// The per-campaign export log, src/<slug>/.campaigns-os/source-export-log.json.
//
// write-handoff-manifest.js copies its entries into the manifest's
// producer_provenance.section_exports[], which campaigns-os doctor requires.
// Two callers write it: export-section.js (npm run extract) for the sections it
// generates, and save-ref.sh for sections exported through the Figma MCP path.

const fs = require('fs');
const path = require('path');
const { isDeepStrictEqual } = require('util');

const EXPORT_LOG_REL = path.join('.campaigns-os', 'source-export-log.json');
const LOCK_WAIT_MS = 10 * 1000;

// The log, or null when nothing was recorded yet. A damaged file is an error and
// never an empty log: the next write would drop every other section's entry, and
// a lost hotspot entry could come back as semantic.
function readExportLog(campaignDir) {
  const logPath = path.join(campaignDir, EXPORT_LOG_REL);
  if (!fs.existsSync(logPath)) return null;
  let problem = 'no entries[] list';
  try {
    const parsed = JSON.parse(fs.readFileSync(logPath, 'utf8'));
    if (parsed && Array.isArray(parsed.entries)) return parsed;
  } catch (error) {
    problem = error.message;
  }
  throw new Error(`export log is damaged and was left as it is: ${logPath} (${problem}). Repair the file, then run this again.`);
}

// What is missing from a manifest's section_exports[]: everything, which
// campaigns-os doctor blocks, or the entry of a partial directly in
// _includes/landing/. validate and handoff both refuse these.
function sectionExportProblems(campaignDir, sectionExports) {
  const logged = new Set((Array.isArray(sectionExports) ? sectionExports : []).map((entry) => entry && entry.section));
  const landingDir = path.join(campaignDir, '_includes', 'landing');
  const unlogged = (fs.existsSync(landingDir) ? fs.readdirSync(landingDir) : [])
    .filter((name) => name.endsWith('.html'))
    .map((name) => name.slice(0, -'.html'.length))
    .filter((section) => !logged.has(section));
  const problems = [];
  if (!logged.size) {
    problems.push('producer_provenance.section_exports[] is empty, which campaigns-os doctor blocks: run save-ref.sh for each exported section or presell page, then re-run handoff');
  }
  if (unlogged.length) {
    problems.push(`no section_exports[] entry for section(s) ${unlogged.join(', ')}: run save-ref.sh for them, then re-run handoff`);
  }
  return problems;
}

// One entry per section: a new run replaces that section's earlier entry.
// Returns the entry the log now holds for the section.
function appendExportLog({ campaignDir, summary, opts = {} }) {
  const logPath = path.join(campaignDir, EXPORT_LOG_REL);
  const entry = {
    exported_at: new Date().toISOString(),
    generator: 'figma-sections-export',
    source_type: summary.type === 'hotspot' ? 'figma_hotspot_image_slice' : 'semantic_figma_export',
    screenshot_fallback_used: false,
    section: summary.section,
    type: summary.type,
    file_key: summary.fileKey || null,
    node_ids: summary.nodeIds,
    node_inputs: summary.nodeInputs,
    command: summary.command,
    partial: summary.partial || null,
    images: summary.images,
    hotspots: summary.hotspots,
    annotations: summary.annotations,
    warnings: summary.warnings,
    dry_run: opts['dry-run'] === true,
    button_name: opts['button-name'] || null,
  };

  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  return withLock(`${logPath}.lock`, () => {
    const log = readExportLog(campaignDir) || { schema_version: 'figma-sections-export-log/v0', entries: [] };

    // save-ref.sh runs for every section, including ones npm run extract made.
    // Keep the extract entry: replacing a hotspot's would relabel an image slice
    // as semantic and let it through the campaigns-os gate.
    const existing = log.entries.find((item) => item.section === entry.section);
    if (entry.type === 'semantic' && existing && existing.type !== 'semantic') return existing;

    // The same export again is not news. Leave the file alone, so repeating a
    // command after handoff does not make validate report a changed log.
    const written = JSON.parse(JSON.stringify(entry));
    if (existing && isDeepStrictEqual({ ...existing, exported_at: null }, { ...written, exported_at: null })) return existing;

    log.entries = log.entries.filter((item) => item.section !== entry.section);
    log.entries.push(entry);
    log.entries.sort((a, b) => String(a.section).localeCompare(String(b.section)));
    fs.writeFileSync(logPath, JSON.stringify(log, null, 2) + '\n');
    return entry;
  });
}

// Parallel section agents each run save-ref.sh, and all of them write this one
// file. Without the lock they read the same log and drop each other's entries.
// As in loop-ledger.js, the lock is a directory and is never taken over: after a
// crash the message says what to remove.
function withLock(lockPath, update) {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      fs.mkdirSync(lockPath);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (Date.now() > deadline) {
        throw new Error(`export log is locked: ${lockPath} — if no other export is running, remove it with: rmdir "${lockPath}"`);
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  try {
    return update();
  } finally {
    fs.rmdirSync(lockPath);
  }
}

module.exports = { EXPORT_LOG_REL, appendExportLog, readExportLog, sectionExportProblems };
