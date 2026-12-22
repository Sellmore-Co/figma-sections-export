// Export log tests. save-ref.sh runs for every section, so it is where the
// default (Figma MCP) export path records the section_exports[] that campaigns-os
// doctor requires, and validate-export must refuse a manifest without them.
// curl is replaced by a local stand-in: no network, no Figma token.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, execFileSync } = require('child_process');
const { promisify } = require('util');
const { PNG } = require('pngjs');

const { buildManifest } = require('../write-handoff-manifest');

const SAVE_REF = path.join(__dirname, '..', 'save-ref.sh');
const VALIDATE = path.join(__dirname, '..', 'validate-export.js');
const GENERATOR_ROOT = path.join(__dirname, '..', '..');
const SLUG = 'fixture';
const FIGMA_URL = 'https://www.figma.com/design/KEY123/Library?node-id=';

// Answers the /v1/images/ lookup, then "downloads" the PNG for the breakpoint
// in the output name. REFUSE makes the lookup fail the way curl -f does on 403/429.
const FAKE_CURL = `#!/usr/bin/env bash
out=""; prev=""
for arg in "$@"; do [ "$prev" = "-o" ] && out="$arg"; prev="$arg"; done
if [ -z "$out" ]; then
  [ -n "$REFUSE" ] && [[ "$*" == *$REFUSE* ]] && exit 22
  echo '{"images":{"node":"https://figma.invalid/render.png"}}'
  exit 0
fi
name="\${out##*-}"
cp "$FAKE_PNG_DIR/$name" "$out"
`;

function write(file, content, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, mode ? { mode } : undefined);
}

// save-ref.sh works relative to the folder it is run in, so a temporary folder
// with src/<slug>/ stands in for the repo root.
function withWorkspace(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fse-log-'));
  const campaignDir = path.join(root, 'src', SLUG);
  write(path.join(root, 'bin', 'curl'), FAKE_CURL, 0o755);
  for (const [name, width] of [['desktop', 1440], ['tablet', 820], ['mobile', 375]]) {
    write(path.join(root, 'png', `${name}.png`), PNG.sync.write(new PNG({ width, height: 4 })));
  }
  write(path.join(campaignDir, 'landing.html'), [
    '---',
    'title: Fixture',
    '---',
    "{% campaign_include 'landing/hero-1.html' %}",
    "{% campaign_include 'landing/benefits-2.html' %}",
    '',
  ].join('\n'));
  for (const section of ['hero-1', 'benefits-2']) {
    write(path.join(campaignDir, '_includes', 'landing', `${section}.html`), '<section class="max-w-[1440px] mx-auto"></section>\n');
  }
  write(path.join(campaignDir, 'assets', 'images', 'hero-1', 'hero.png'), 'fixture');

  const saveRefArgs = (section, nodes, refuse = '') => [SAVE_REF, [SLUG, section, ...nodes], {
    cwd: root,
    encoding: 'utf8',
    stdio: 'pipe',
    env: {
      ...process.env,
      PATH: `${path.join(root, 'bin')}${path.delimiter}${process.env.PATH}`,
      FAKE_PNG_DIR: path.join(root, 'png'),
      FIGMA_ACCESS_TOKEN: 'offline-test',
      FIGMA_FILE_KEY: 'KEY123',
      REFUSE: refuse,
    },
  }];
  const logPath = path.join(campaignDir, '.campaigns-os', 'source-export-log.json');
  const workspace = {
    campaignDir,
    logPath,
    saveRef: (...args) => execFileSync(...saveRefArgs(...args)),
    saveRefAsync: (...args) => promisify(execFile)(...saveRefArgs(...args)),
    entries: () => (fs.existsSync(logPath) ? JSON.parse(fs.readFileSync(logPath, 'utf8')).entries : []),
  };
  const cleanUp = () => fs.rmSync(root, { recursive: true, force: true });
  return Promise.resolve().then(() => fn(workspace)).finally(cleanUp);
}

function validate(campaignDir) {
  try {
    return { ok: true, stdout: execFileSync('node', [VALIDATE, campaignDir, '--quiet'], { stdio: 'pipe', encoding: 'utf8' }) };
  } catch (error) {
    return { ok: false, stdout: error.stdout };
  }
}

function handoffAndValidate(campaignDir) {
  const manifest = buildManifest({ campaignDir, slug: SLUG, generatorRoot: GENERATOR_ROOT });
  write(path.join(campaignDir, '.campaigns-os', 'source-html-manifest.json'), JSON.stringify(manifest, null, 2));
  return { ...validate(campaignDir), manifest };
}

module.exports = function registerExportLogTests({ assert, test }) {
  console.log('export log');

  test('save-ref.sh records the section in the export log, in the shape export-section.js writes', () => withWorkspace(({ saveRef, entries }) => {
    saveRef('hero-1', [`${FIGMA_URL}143-10703`, '143-10748', '143:13028']);
    const [entry, ...others] = entries();
    assert.ok(entry, 'expected save-ref.sh to write an export log entry');
    assert.strictEqual(others.length, 0);
    assert.match(entry.exported_at, /^\d{4}-\d{2}-\d{2}T/);
    assert.deepStrictEqual(entry, {
      exported_at: entry.exported_at,
      generator: 'figma-sections-export',
      source_type: 'semantic_figma_export',
      screenshot_fallback_used: false,
      section: 'hero-1',
      type: 'semantic',
      file_key: 'KEY123',
      node_ids: { desktop: '143:10703', tablet: '143:10748', mobile: '143:13028' },
      node_inputs: { desktop: `${FIGMA_URL}143-10703`, tablet: '143-10748', mobile: '143:13028' },
      command: `./scripts/save-ref.sh ${SLUG} hero-1 ${FIGMA_URL}143-10703 143-10748 143:13028`,
      partial: `src/${SLUG}/_includes/landing/hero-1.html`,
      images: [],
      hotspots: {},
      annotations: 0,
      warnings: [],
      dry_run: false,
      button_name: null,
    });
  }));

  test('save-ref.sh run again replaces its entry, and a run that saves nothing leaves it alone', () => withWorkspace(({ saveRef, entries }) => {
    saveRef('hero-1', ['1:1', '1:2', '1:3']);
    saveRef('hero-1', ['2:1', '2:2', '2:3'], '2%3A2');
    assert.deepStrictEqual(entries().map((entry) => entry.section), ['hero-1']);
    assert.deepStrictEqual(entries()[0].node_ids, { desktop: '2:1', tablet: '2:2', mobile: '2:3' });
    assert.deepStrictEqual(entries()[0].warnings, ['tablet: no render URL returned by /v1/images.']);

    saveRef('hero-1', ['3:1', '3:2', '3:3'], 'figma.com');
    assert.strictEqual(entries()[0].node_ids.desktop, '2:1');
  }));

  test('save-ref.sh does not relabel a section npm run extract logged as a hotspot', () => withWorkspace(({ logPath, saveRef, entries }) => {
    const hotspot = { section: 'benefits-2', type: 'hotspot', source_type: 'figma_hotspot_image_slice', node_ids: { desktop: '9:9' } };
    write(logPath, JSON.stringify({ schema_version: 'figma-sections-export-log/v0', entries: [hotspot] }));
    saveRef('benefits-2', ['9:9', '9:8', '9:7']);
    saveRef('hero-1', ['1:1', '1:2', '1:3']);
    assert.deepStrictEqual(entries().map((entry) => `${entry.section} ${entry.type}`), ['benefits-2 hotspot', 'hero-1 semantic']);
    assert.deepStrictEqual(entries()[0], hotspot);
  }));

  test('save-ref.sh run again with the same frames leaves the log alone, so validate still passes after handoff', () => withWorkspace(({ campaignDir, logPath, saveRef }) => {
    saveRef('hero-1', ['1:1', '1:2', '1:3']);
    saveRef('benefits-2', ['2:1', '2:2', '2:3']);
    assert.ok(handoffAndValidate(campaignDir).ok);
    const before = fs.readFileSync(logPath, 'utf8');
    saveRef('hero-1', ['1:1', '1:2', '1:3']);
    assert.strictEqual(fs.readFileSync(logPath, 'utf8'), before);
    const result = validate(campaignDir);
    assert.ok(result.ok, `expected validate-export to pass, got:\n${result.stdout}`);
  }));

  test('a damaged export log stops save-ref.sh and the manifest writer, and is left as it is', () => withWorkspace(({ campaignDir, logPath, saveRef }) => {
    const damaged = '{ "entries": [ { "section": "hero-1", "type": "hotspot" }, ] }\n';
    write(logPath, damaged);
    assert.throws(() => saveRef('benefits-2', ['2:1', '2:2', '2:3']), /export log is damaged and was left as it is: .*source-export-log\.json/);
    assert.throws(() => handoffAndValidate(campaignDir), /export log is damaged and was left as it is/);
    assert.strictEqual(fs.readFileSync(logPath, 'utf8'), damaged);
    assert.deepStrictEqual(fs.readdirSync(path.dirname(logPath)), ['source-export-log.json'], 'expected the lock to be released');
  }));

  test('validate-export refuses a manifest without section_exports[] for every partial, and passes once save-ref.sh ran for each', () => withWorkspace(({ campaignDir, logPath, saveRef }) => {
    saveRef('hero-1', ['1:1', '1:2', '1:3']);
    saveRef('benefits-2', ['2:1', '2:2', '2:3']);
    fs.rmSync(logPath, { force: true });
    let result = handoffAndValidate(campaignDir);
    assert.ok(!result.ok, 'expected validate-export to refuse an empty section_exports[]');
    assert.match(result.stdout, /section_exports\[\] is empty/);

    saveRef('hero-1', ['1:1', '1:2', '1:3']);
    result = handoffAndValidate(campaignDir);
    assert.ok(!result.ok, 'expected validate-export to refuse a manifest that misses a section');
    assert.match(result.stdout, /no section_exports\[\] entry for section\(s\) benefits-2:/);
    assert.doesNotMatch(result.stdout, /section_exports\[\] is empty/);

    saveRef('benefits-2', ['2:1', '2:2', '2:3']);
    result = handoffAndValidate(campaignDir);
    assert.ok(result.ok, `expected validate-export to pass, got:\n${result.stdout}`);
    const { section_exports: sectionExports, figma_file_key: fileKey } = result.manifest.producer_provenance;
    assert.deepStrictEqual(sectionExports.map((entry) => entry.section), ['benefits-2', 'hero-1']);
    assert.strictEqual(fileKey, 'KEY123');
  }));

  test('save-ref.sh runs for several sections at once and none drops another entry', () => withWorkspace(async ({ saveRefAsync, entries }) => {
    const sections = Array.from({ length: 12 }, (_, index) => `s-${String(index + 10)}`);
    await Promise.all(sections.map((section) => saveRefAsync(section, ['1:1', '1:2', '1:3'])));
    assert.deepStrictEqual(entries().map((entry) => entry.section), sections);
  }));
};
