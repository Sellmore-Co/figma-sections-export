#!/usr/bin/env node
// Validate local Figma export output against the public starter-template patterns.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Liquid } = require('liquidjs');
const { SCHEMA_VERSION: MANIFEST_SCHEMA_VERSION, PAGE_DETECTORS } = require('./write-handoff-manifest');
const { sectionExportProblems } = require('./lib/export-log');
const { REQUIRED_VIEWPORTS, readPngHeader } = require('./lib/page-screenshots');
const { extractFontUsages, isSafeFamily, parseFontFaces } = require('./font-contract');

const root = path.resolve(__dirname, '..');
const srcRoot = path.join(root, 'src');
const args = process.argv.slice(2);
const targets = [];
let quiet = false;

for (const arg of args) {
  if (arg === '--help' || arg === '-h') {
    printHelp();
    process.exit(0);
  }
  if (arg === '--quiet') {
    quiet = true;
    continue;
  }
  targets.push(arg);
}

const errors = [];
const warnings = [];
const CANONICAL_WIDTHS = { desktop: [1440], mobile: [375, 390] };
const engine = new Liquid({ strictFilters: false, strictVariables: false });

const scanRoots = resolveTargets(targets);

for (const scanRoot of scanRoots) {
  if (!fs.existsSync(scanRoot)) {
    errors.push(`${relative(scanRoot)}: target does not exist`);
    continue;
  }
  validateCampaign(scanRoot);
}

if (!quiet) {
  console.log(`[validate-export] scanned ${scanRoots.map(relative).join(', ') || 'nothing'}`);
}

if (warnings.length && !quiet) {
  console.log(`\nWarnings (${warnings.length}):`);
  for (const warning of warnings) console.log(`  - ${warning}`);
}

if (errors.length) {
  console.log(`\nErrors (${errors.length}):`);
  for (const error of errors) console.log(`  - ${error}`);
  process.exit(1);
}

console.log('[validate-export] PASS');

function printHelp() {
  console.log(`Usage:
  npm run validate
  npm run validate -- <slug>
  npm run validate -- <path>

Checks exported local campaigns for:
  - invalid Liquid syntax
  - flat image paths that should be namespaced
  - hardcoded visible copy in landing partials
  - unprefixed section variables
  - per-section JS files instead of shared landing.js
  - landing handoff files under landing.html and _includes/landing/
  - Swiper/accordion/expandable/video markup that bypasses shared data-* contracts
  - missing reference wrappers for landing and presell pages
  - source-html manifest (.campaigns-os/source-html-manifest.json) consistency when present,
    including desktop + mobile source screenshots per page (campaigns-os 1.20 intake gate)
    and a section_exports[] entry for every landing partial`);
}

function resolveTargets(rawTargets) {
  if (!rawTargets.length) {
    if (!fs.existsSync(srcRoot)) return [];
    return fs.readdirSync(srcRoot)
      .map((entry) => path.join(srcRoot, entry))
      .filter((entryPath) => fs.statSync(entryPath).isDirectory());
  }

  return rawTargets.map((target) => {
    const direct = path.resolve(root, target);
    if (fs.existsSync(direct)) return direct;
    return path.join(srcRoot, target);
  });
}

function validateCampaign(campaignDir) {
  const relCampaign = relative(campaignDir);
  const files = walk(campaignDir)
    .filter((file) => !file.includes(`${path.sep}template-stock${path.sep}`))
    .filter((file) => /\.(html|js|css)$/.test(file));
  const htmlFiles = files.filter((file) => file.endsWith('.html'));
  const includeFiles = htmlFiles.filter((file) => file.includes(`${path.sep}_includes${path.sep}`));
  const landingIncludeFiles = includeFiles.filter((file) => file.includes(`${path.sep}_includes${path.sep}landing${path.sep}`));
  const pageFiles = htmlFiles.filter((file) => !file.includes(`${path.sep}_includes${path.sep}`) && !file.includes(`${path.sep}_layouts${path.sep}`));
  const jsFiles = files.filter((file) => file.endsWith('.js'));

  if (landingIncludeFiles.length && !fs.existsSync(path.join(campaignDir, '_layouts', 'base-landing.html'))) {
    warnings.push(`${relCampaign}: landing sections exist but _layouts/base-landing.html is missing`);
  }

  if (landingIncludeFiles.length && !fs.existsSync(path.join(campaignDir, 'landing.html'))) {
    errors.push(`${relCampaign}: landing sections should be assembled by landing.html for developer handoff`);
  }

  validateEntryUrl(campaignDir);

  for (const file of includeFiles) {
    if (!file.includes(`${path.sep}_includes${path.sep}landing${path.sep}`)) {
      warnings.push(`${relative(file)}: landing handoff partials should live under _includes/landing/ to avoid checkout include collisions`);
    }
  }

  for (const file of htmlFiles) {
    validateLiquid(file);
    validateAssetReferences(file, campaignDir);
  }

  for (const file of includeFiles) {
    validateLandingPartial(file);
  }

  for (const file of pageFiles) {
    validatePage(file, campaignDir);
  }

  validateJsFiles(jsFiles, campaignDir);
  validateFontContract(campaignDir, htmlFiles);
  validateHandoffManifest(campaignDir);
}

function validateFontContract(campaignDir, htmlFiles) {
  const relCampaign = relative(campaignDir);

  // Collect every custom (non-system, non-Google-default) font family used.
  const usedFamilies = new Map(); // family -> example file (relative)
  for (const file of htmlFiles) {
    const html = fs.readFileSync(file, 'utf8');
    for (const { family } of extractFontUsages(html)) {
      if (isSafeFamily(family)) continue;
      if (!usedFamilies.has(family)) usedFamilies.set(family, relative(file));
    }
  }
  if (!usedFamilies.size) return;

  // Read the font contract (assets/css/fonts.css).
  const cssPath = path.join(campaignDir, 'assets', 'css', 'fonts.css');
  const css = fs.existsSync(cssPath) ? fs.readFileSync(cssPath, 'utf8') : '';
  const faces = parseFontFaces(css);
  const declared = new Set(faces.map((f) => f.family.toLowerCase()));

  for (const [family, exampleFile] of usedFamilies) {
    if (!declared.has(family.toLowerCase())) {
      errors.push(
        `${exampleFile}: custom font "${family}" is used but has no @font-face in assets/css/fonts.css — run \`npm run fonts -- ${path.basename(campaignDir)}\` (text falls back to ui-sans-serif otherwise)`
      );
    }
  }

  // Each declared face must resolve to at least one font file on disk.
  // A .woff2-only handoff is fine, so warn only when NO local source exists.
  for (const face of faces) {
    const localUrls = face.srcUrls.filter((url) => !/^(https?:)?\/\//.test(url) && !url.startsWith('data:'));
    if (!localUrls.length) continue;
    const anyPresent = localUrls.some((url) => fs.existsSync(path.resolve(path.dirname(cssPath), url)));
    if (!anyPresent) {
      warnings.push(
        `${relative(cssPath)}: @font-face "${face.family}" has no font file on disk (${localUrls.join(', ')}) — the brand/designer must supply it before handoff`
      );
    }
  }
}

function validateHandoffManifest(campaignDir) {
  const manifestPath = path.join(campaignDir, '.campaigns-os', 'source-html-manifest.json');
  if (!fs.existsSync(manifestPath)) {
    // Manifest is only required at handoff time; absent during normal section iteration.
    return;
  }

  const relManifest = relative(manifestPath);
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    errors.push(`${relManifest}: invalid JSON (${error.message})`);
    return;
  }

  if (manifest.schema_version !== MANIFEST_SCHEMA_VERSION) {
    errors.push(`${relManifest}: schema_version "${manifest.schema_version}" is not "${MANIFEST_SCHEMA_VERSION}"`);
  }

  if (!Array.isArray(manifest.pages)) {
    errors.push(`${relManifest}: pages must be an array`);
    return;
  }

  const seenPageIds = new Set();
  for (const entry of manifest.pages) {
    if (!entry || typeof entry !== 'object') {
      errors.push(`${relManifest}: pages[] contains a non-object entry`);
      continue;
    }
    const { page_id, path: relPath, page_type } = entry;
    if (!page_id || !relPath || !page_type) {
      errors.push(`${relManifest}: pages[] entry missing required fields (page_id, path, page_type)`);
      continue;
    }
    if (seenPageIds.has(page_id)) {
      errors.push(`${relManifest}: duplicate page_id "${page_id}"`);
    }
    seenPageIds.add(page_id);

    const targetPath = path.join(campaignDir, relPath);
    if (!fs.existsSync(targetPath)) {
      errors.push(`${relManifest}: page "${page_id}" claims path "${relPath}" but file does not exist`);
    }
  }

  validateManifestProvenance(campaignDir, relManifest, manifest);
  validateManifestFiles(campaignDir, relManifest, manifest);
  validateManifestScreenshots(campaignDir, relManifest, manifest);

  // Inverse check: any landing.html / presell.html on disk should be in the manifest.
  for (const detector of PAGE_DETECTORS) {
    const onDisk = fs.existsSync(path.join(campaignDir, detector.filename));
    const inManifest = manifest.pages.some((p) => p && p.path === detector.filename);
    if (onDisk && !inManifest) {
      warnings.push(`${relManifest}: ${detector.filename} exists on disk but is missing from manifest pages[]`);
    }
  }
}

function validateManifestProvenance(campaignDir, relManifest, manifest) {
  const provenance = manifest.producer_provenance;
  if (!provenance) return;
  const manifestFiles = Array.isArray(manifest.files) ? manifest.files : [];

  if (provenance.source_type !== 'semantic_figma_export') {
    errors.push(`${relManifest}: producer_provenance.source_type must be "semantic_figma_export" for Campaigns OS semantic handoff`);
  }
  if (provenance.screenshot_fallback_used !== false) {
    errors.push(`${relManifest}: producer_provenance.screenshot_fallback_used must be false`);
  }
  if (!Number.isInteger(provenance.semantic_section_count) || provenance.semantic_section_count <= 0) {
    errors.push(`${relManifest}: producer_provenance.semantic_section_count must be a positive integer`);
  }
  if (provenance.breakpoint_image_count != null && (!Number.isInteger(provenance.breakpoint_image_count) || provenance.breakpoint_image_count < 0)) {
    errors.push(`${relManifest}: producer_provenance.breakpoint_image_count must be a non-negative integer`);
  }
  if (!/^[0-9a-f]{64}$/.test(String(provenance.material_fingerprint || ''))) {
    errors.push(`${relManifest}: producer_provenance.material_fingerprint must be a sha256 hex string`);
  }
  if (!manifestFiles.some((entry) => entry && entry.role === 'partial')) {
    errors.push(`${relManifest}: files[] must include at least one section partial for semantic Figma exports`);
  }
  if (!manifestFiles.some((entry) => entry && entry.role === 'asset')) {
    errors.push(`${relManifest}: files[] must include at least one exported asset for semantic Figma exports`);
  }
  if (provenance.export_log) {
    const exportLogPath = path.join(campaignDir, provenance.export_log);
    if (!fs.existsSync(exportLogPath)) {
      errors.push(`${relManifest}: producer_provenance.export_log "${provenance.export_log}" does not exist`);
    }
  }
  if (Array.isArray(provenance.section_exports)) {
    for (const section of provenance.section_exports) {
      if (!section || typeof section !== 'object') {
        errors.push(`${relManifest}: producer_provenance.section_exports contains a non-object entry`);
        continue;
      }
      if (!section.section || !section.type) {
        errors.push(`${relManifest}: section_exports[] entry missing section or type`);
      }
      if (section.type === 'hotspot' || section.source_type === 'figma_hotspot_image_slice') {
        errors.push(`${relManifest}: section export "${section.section || '(unknown)'}" is hotspot image-slice output, not semantic handoff material`);
      }
      if (!section.node_ids || !Object.keys(section.node_ids).length) {
        warnings.push(`${relManifest}: section export "${section.section || '(unknown)'}" has no node_ids`);
      }
    }
  }

  // campaigns-os doctor blocks intake when section_exports[] is empty. Fail here
  // too, and name every partial without an entry so a half-logged page fails.
  for (const problem of sectionExportProblems(campaignDir, provenance.section_exports)) {
    errors.push(`${relManifest}: ${problem}`);
  }
}

// campaigns-os 1.20 blocks intake (DESIGN_SOURCE_PACKAGE_NOT_READY) unless every
// page has an available desktop AND mobile source screenshot. Fail here so a
// local PASS predicts an intake pass. Width is a warning only: the gate does
// not check it, and the refs on disk are not all 1x. save-ref.sh rendered at
// scale=1.5 until 2c56453 (July 2026), so every ref set saved before then is
// 2160 / 563 px wide and a strict 1440 / 375 rule would fail all of them.
// Mixed 1x and 1.5x refs on one page are still refused at stitch time, with
// the widths named, because that page would have a jagged edge.
function validateManifestScreenshots(campaignDir, relManifest, manifest) {
  if (!manifest.producer_provenance) return; // legacy manifest, pre-provenance
  for (const page of manifest.pages) {
    if (!page || typeof page !== 'object' || !page.page_id) continue;
    const label = `${relManifest}: page "${page.page_id}"`;
    if (!Array.isArray(page.screenshots)) {
      errors.push(`${label} has no screenshots[] — re-run \`npm run handoff -- <slug>\` so the per-section _ref/ renders are stitched into desktop + mobile page screenshots (campaigns-os 1.20 intake gate)`);
      continue;
    }
    const byViewport = new Map();
    for (const shot of page.screenshots) {
      if (!shot || typeof shot !== 'object' || !shot.viewport) {
        errors.push(`${label} screenshots[] contains an entry without a viewport`);
        continue;
      }
      if (byViewport.has(shot.viewport)) errors.push(`${label} has more than one ${shot.viewport} screenshot entry`);
      byViewport.set(shot.viewport, shot);
    }
    for (const viewport of REQUIRED_VIEWPORTS) {
      const shot = byViewport.get(viewport);
      if (!shot) {
        errors.push(`${label} has no ${viewport} screenshot entry — campaigns-os intake requires desktop and mobile source proof`);
        continue;
      }
      if (shot.availability !== 'available' || shot.kind !== 'source_screenshot') {
        errors.push(`${label} ${viewport} screenshot is not available: ${shot.unavailable_reason || 'no reason recorded'}`);
        continue;
      }
      validateScreenshotFile(campaignDir, label, shot);
    }
    const tablet = byViewport.get('tablet');
    if (tablet && tablet.availability === 'available') validateScreenshotFile(campaignDir, label, tablet);
  }
}

function validateScreenshotFile(campaignDir, label, shot) {
  const { viewport } = shot;
  if (!shot.path) {
    errors.push(`${label} ${viewport} screenshot has no path`);
    return;
  }
  const target = path.join(campaignDir, shot.path);
  if (!fs.existsSync(target)) {
    errors.push(`${label} ${viewport} screenshot "${shot.path}" does not exist`);
    return;
  }
  if (!/^(sha256:)?[0-9a-f]{64}$/.test(String(shot.sha256 || ''))) {
    errors.push(`${label} ${viewport} screenshot "${shot.path}" has no valid sha256`);
  } else if (sha256File(target) !== String(shot.sha256).replace(/^sha256:/, '')) {
    errors.push(`${label} ${viewport} screenshot "${shot.path}" hash mismatch — re-run handoff after changing _ref/ renders`);
  }
  const dims = readPngHeader(target);
  if (!dims) {
    errors.push(`${label} ${viewport} screenshot "${shot.path}" is not a PNG`);
    return;
  }
  if (shot.width !== dims.width || shot.height !== dims.height) {
    errors.push(`${label} ${viewport} screenshot "${shot.path}" records ${shot.width}x${shot.height} but the file is ${dims.width}x${dims.height}`);
  }
  const canonical = CANONICAL_WIDTHS[viewport];
  if (canonical && !canonical.includes(dims.width)) {
    warnings.push(`${label} ${viewport} screenshot is ${dims.width}px wide; the canonical ${viewport} frame width is ${canonical.join(' or ')}px`);
  }
}

function validateManifestFiles(campaignDir, relManifest, manifest) {
  if (!Array.isArray(manifest.files)) return;

  const hash = crypto.createHash('sha256');
  for (const entry of manifest.files) {
    if (!entry || typeof entry !== 'object') {
      errors.push(`${relManifest}: files[] contains a non-object entry`);
      continue;
    }
    if (!entry.path || !entry.sha256) {
      errors.push(`${relManifest}: files[] entry missing path or sha256`);
      continue;
    }
    if (!['page', 'partial', 'layout', 'asset', 'export_log', 'support'].includes(entry.role)) {
      errors.push(`${relManifest}: files[] entry "${entry.path}" has invalid or missing role`);
      continue;
    }
    if (!/^[0-9a-f]{64}$/.test(String(entry.sha256))) {
      errors.push(`${relManifest}: files[] entry "${entry.path}" has invalid sha256`);
      continue;
    }
    const targetPath = path.join(campaignDir, entry.path);
    if (!fs.existsSync(targetPath)) {
      errors.push(`${relManifest}: files[] entry "${entry.path}" does not exist`);
      continue;
    }
    const actual = sha256File(targetPath);
    if (actual !== entry.sha256) {
      errors.push(`${relManifest}: files[] entry "${entry.path}" hash mismatch`);
      continue;
    }
    hash.update(`${entry.sha256}  ${entry.path}\n`);
  }

  const fingerprint = manifest.producer_provenance && manifest.producer_provenance.material_fingerprint;
  if (fingerprint && manifest.files.length && hash.digest('hex') !== fingerprint) {
    errors.push(`${relManifest}: producer_provenance.material_fingerprint does not match files[] inventory`);
  }
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function validateEntryUrl(campaignDir) {
  const slug = path.basename(campaignDir);
  const campaignsPath = path.join(root, '_data', 'campaigns.json');
  if (!fs.existsSync(campaignsPath)) return;

  let campaigns;
  try {
    campaigns = JSON.parse(fs.readFileSync(campaignsPath, 'utf8'));
  } catch {
    return;
  }

  const entryUrl = campaigns?.[slug]?.entry_url;
  if (!entryUrl) return;

  const entryFile = entryUrl.replace(/^\/+|\/+$/g, '').replace(/\.html$/i, '') + '.html';
  if (!fs.existsSync(path.join(campaignDir, entryFile))) {
    errors.push(`${relative(campaignDir)}: _data/campaigns.json entry_url "${entryUrl}" does not match ${entryFile}`);
  }

  const indexPath = path.join(campaignDir, 'index.html');
  if (fs.existsSync(indexPath)) {
    const index = fs.readFileSync(indexPath, 'utf8');
    if (/window\.location\.replace\(["'](?:landing|presell)\.html["']\)/.test(index)) {
      warnings.push(`${relative(indexPath)}: preview redirect is unnecessary; use _data/campaigns.json entry_url instead`);
    }
  }
}

function validateLiquid(file) {
  const raw = fs.readFileSync(file, 'utf8');
  if (/TODO: replace|Your Heading Here|Your body copy here|Section partial not yet exported/i.test(raw)) {
    warnings.push(`${relative(file)}: scaffold placeholder text remains`);
  }

  const content = stripFrontmatter(raw)
    .replace(/{%\s*campaign_include\b[^%]*%}/g, '')
    .replace(/{%\s*schema\b[\s\S]*?{%\s*endschema\s*%}/g, '');

  try {
    engine.parse(content);
  } catch (error) {
    errors.push(`${relative(file)}: invalid Liquid (${error.message})`);
  }
}

function validateAssetReferences(file, campaignDir) {
  const content = fs.readFileSync(file, 'utf8');
  const rel = relative(file);
  const assetRefs = [...content.matchAll(/(['"])(images\/[^'"]+)\1\s*\|\s*campaign_asset/g)].map((match) => match[2]);

  for (const assetPath of assetRefs) {
    const parts = assetPath.split('/');
    if (parts.length === 2) {
      errors.push(`${rel}: flat image path "${assetPath}" should be images/{section}/... or images/_shared/...`);
    }

    const full = path.join(campaignDir, 'assets', assetPath);
    if (!fs.existsSync(full)) {
      warnings.push(`${rel}: campaign_asset reference "${assetPath}" does not exist yet`);
    }
  }
}

function validateLandingPartial(file) {
  const content = fs.readFileSync(file, 'utf8');
  const rel = relative(file);
  const section = path.basename(file, '.html');
  const sectionPrefix = section.replace(/-/g, '_');

  if (!/max-w-\[(?:1440px|800px)\]|max-w-7xl/.test(content)) {
    warnings.push(`${rel}: no obvious max-width wrapper found`);
  }

  if (/lg:px-\[120px\]/.test(content) && !/lg:px-\[60px\][^"]*xl:px-\[120px\]/.test(content)) {
    warnings.push(`${rel}: uses lg:px-[120px] without the lg:px-[60px] xl:px-[120px] bridge`);
  }

  if (/<script\b/i.test(content)) {
    warnings.push(`${rel}: inline script found; prefer shared landing.js data-* behavior unless matching reference exception`);
  }

  for (const issue of embeddedCopyVariables(content)) {
    errors.push(`${rel}: suspicious Liquid variable "{{ ${issue} }}" looks like Figma copy was concatenated into the variable name`);
  }

  if (/class=["'][^"']*\bswiper\b/.test(content) || /\bdata-swiper\b/.test(content)) {
    if (!/\bdata-swiper-root\b/.test(content)) {
      errors.push(`${rel}: Swiper markup must include data-swiper-root on the root wrapper`);
    }
    if (!/\bdata-slides\b/.test(content)) {
      warnings.push(`${rel}: Swiper root should declare data-slides/data-gap/data-loop values`);
    }
    if (/\bswiper-pagination\b/.test(content) && !/rounded-\[(?:24|30|999)px\]|rounded-full/.test(content)) {
      warnings.push(`${rel}: Swiper pagination has no obvious rounded pill/container; compare against Figma mobile tablist/dot wrapper`);
    }
  }

  if (/\bdata-accordion-item\b/.test(content) && !/\bdata-accordion\b/.test(content)) {
    errors.push(`${rel}: accordion items require a data-accordion wrapper`);
  }

  if (/\bdata-expandable\b/.test(content)) {
    if (!/\bdata-expandable-panel\b/.test(content)) {
      errors.push(`${rel}: data-expandable requires a data-expandable-panel`);
    }
    if (!/\bdata-expandable-toggle\b/.test(content)) {
      errors.push(`${rel}: data-expandable requires a data-expandable-toggle`);
    }
  }

  if (/\bdata-expandable-panel\b/.test(content) && !/\bdata-expandable\b/.test(content)) {
    errors.push(`${rel}: data-expandable-panel requires a data-expandable wrapper`);
  }

  if (/\bdata-modal-trigger\b/.test(content)) {
    if (!/\bdata-modal-type=/.test(content)) {
      warnings.push(`${rel}: data-modal-trigger should declare data-modal-type`);
    }
    if (!/\bdata-modal-src=|\bdata-modal-target=/.test(content)) {
      errors.push(`${rel}: data-modal-trigger requires data-modal-src or data-modal-target`);
    }
  }

  if (/\bdata-video-inline\b/.test(content) && !/\bdata-video-src=/.test(content)) {
    errors.push(`${rel}: data-video-inline requires data-video-src`);
  }

  for (const variable of liquidVariables(content)) {
    if (isAllowedSharedVariable(variable)) continue;
    if (variable.startsWith(sectionPrefix + '_')) continue;
    if (variable.startsWith('campaign.')) continue;
    warnings.push(`${rel}: variable "{{ ${variable} }}" is not prefixed with "${sectionPrefix}_"`);
  }

  for (const text of hardcodedTextSnippets(content)) {
    warnings.push(`${rel}: hardcoded copy "${text}" should usually be a frontmatter variable`);
  }
}

function validatePage(file, campaignDir) {
  const raw = fs.readFileSync(file, 'utf8');
  const rel = relative(file);
  const frontmatter = getFrontmatter(raw);
  const isPresell = /page_layout:\s*base-presell\.html/.test(frontmatter) || path.basename(file) === 'presell.html';
  const isLanding = /page_layout:\s*base-landing\.html/.test(frontmatter);

  if (isPresell) {
    if (!/page_layout:\s*base-presell\.html/.test(frontmatter)) {
      errors.push(`${rel}: presell page should use page_layout: base-presell.html`);
    }
    if (!fs.existsSync(path.join(campaignDir, '_layouts', 'base-presell.html'))) {
      errors.push(`${relative(campaignDir)}: presell page exists but _layouts/base-presell.html is missing`);
    }
    if (!/max-w-\[800px\]/.test(raw)) {
      warnings.push(`${rel}: presell page should use the editorial max-w-[800px] article wrapper`);
    }
    if (!/images\/presell\//.test(raw)) {
      warnings.push(`${rel}: presell assets should live under images/presell/`);
    }
    if (!/next_url:/.test(frontmatter)) {
      errors.push(`${rel}: presell frontmatter should define next_url`);
    }
    return;
  }

  if (isLanding && !fs.existsSync(path.join(campaignDir, 'assets', 'js', 'landing.js'))) {
    errors.push(`${relative(campaignDir)}: base-landing page exists but assets/js/landing.js is missing`);
  }
}

function validateJsFiles(jsFiles, campaignDir) {
  for (const file of jsFiles) {
    const rel = relative(file);
    if (rel.endsWith('assets/js/landing.js')) continue;
    if (rel.includes('assets/js/presell/')) continue;
    if (/assets\/js\/[^/]+-(slider|accordion|swiper|countdown)\.js$/.test(toPosix(rel))) {
      errors.push(`${rel}: per-section JS found; use shared assets/js/landing.js data-* behavior`);
    }
  }
}

function liquidVariables(content) {
  const out = [];
  for (const match of content.matchAll(/{{\s*([^}|]+?)(?:\s*\|[^}]*)?}}/g)) {
    const variable = match[1].trim();
    if (!variable) continue;
    if (/^['"`0-9]/.test(variable)) continue;
    if (/[\s()[\]+\-*/]/.test(variable)) continue;
    out.push(variable);
  }
  return [...new Set(out)];
}

function embeddedCopyVariables(content) {
  const out = [];
  for (const match of content.matchAll(/{{\s*([a-z][a-z0-9_]*)([A-Z][^}|]*?(?:\\"|"|[.!?]))\s*}}/g)) {
    const expression = `${match[1]}${match[2]}`.replace(/\s+/g, ' ').trim();
    if (expression.length > 40 || /\s/.test(match[2])) out.push(expression);
  }
  return [...new Set(out)];
}

function isAllowedSharedVariable(variable) {
  return new Set([
    'next_url',
    'cta_text',
    'cta_button_arrow',
    'guarantee_icon',
    'guarantee_text',
    'content',
    'title',
    'page_type',
    'style',
    'script'
  ]).has(variable);
}

function stripFrontmatter(content) {
  return content.replace(/^---\n[\s\S]*?\n---\n?/, '');
}

function getFrontmatter(content) {
  const match = content.match(/^---\n([\s\S]*?)\n---/);
  return match ? match[1] : '';
}

function hardcodedTextSnippets(content) {
  const snippets = new Set();
  const withoutIgnored = content
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/{%[\s\S]*?%}/g, ' ')
    .replace(/{{[\s\S]*?}}/g, ' ');

  for (const match of withoutIgnored.matchAll(/>([^<>]+)</g)) {
    collectHardcodedSnippet(snippets, match[1]);
  }

  for (const match of withoutIgnored.matchAll(/\b(?:alt|aria-label|title)=["']([^"']+)["']/gi)) {
    collectHardcodedSnippet(snippets, match[1]);
  }

  return [...snippets].slice(0, 12);
}

function collectHardcodedSnippet(snippets, value) {
  const text = decodeHtmlEntities(value).replace(/\s+/g, ' ').trim();
  if (!text) return;
  if (text.length < 4) return;
  if (/^[\W\d_]+$/.test(text)) return;
  if (/^(previous|next|close|open|menu|play|pause)$/i.test(text)) return;
  if (/^(http|\/|#)/i.test(text)) return;

  const wordCount = (text.match(/[A-Za-z0-9][A-Za-z0-9'-]*/g) || []).length;
  if (wordCount < 2 && text.length < 18) return;

  snippets.add(text.length > 80 ? text.slice(0, 77) + '...' : text);
}

function decodeHtmlEntities(value) {
  return value
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function walk(dir, files = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '_site' || entry.name === '.git' || entry.name === '.campaigns-os') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, files);
    if (entry.isFile()) files.push(full);
  }
  return files;
}

function relative(file) {
  return toPosix(path.relative(root, file));
}

function toPosix(value) {
  return value.split(path.sep).join('/');
}
