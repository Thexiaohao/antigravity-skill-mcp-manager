import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inferCategory, DEFAULT_CATEGORIES } from '../default-catalog.mjs';
import {
  createCatalogEngine,
  normalizeMetadata,
  parseFrontmatter,
} from '../catalog-core.mjs';

test('inferCategory uses word boundaries so "quick" never triggers UI', () => {
  assert.equal(
    inferCategory('ponytail-help', 'Quick reference for ponytail levels, skills and commands.', 'ponytail'),
    '代码审查与开发效率'
  );
  assert.equal(
    inferCategory('workflow-helper', 'Quick reference guide for internal workflow orchestration.', 'helper'),
    '系统编排与协作'
  );
  assert.equal(
    inferCategory(
      'fast',
      'Reduce Antigravity task latency with batched search, apply_edits, quick_outline for CSS/HTML/TS, run_checks.',
      'agy-fast'
    ),
    '代码审查与开发效率'
  );
  assert.equal(
    inferCategory('ui-helper', 'Tailwind CSS styling and shadcn UI components.', ''),
    '前端与 UI 设计'
  );
});

test('parseFrontmatter parses folded YAML blocks and quoted names', () => {
  const md = `---
name: "sample-skill"
description: >
  Line one with details
  and line two continued.
extra: ignored
---
# Body
`;
  const parsed = parseFrontmatter(md);
  assert.equal(parsed.name, 'sample-skill');
  assert.equal(parsed.description, 'Line one with details and line two continued.');
});

test('normalizeMetadata migrates v3 categories to include 代码审查与开发效率 once', () => {
  const v3 = {
    version: 3,
    categories: ['前端与 UI 设计', '浏览器与逆向调试', '系统编排与协作'],
    skills: {},
    mcps: {},
  };
  const { meta: migratedMeta, migrated } = normalizeMetadata(v3);
  assert.equal(migrated, true);
  assert.equal(migratedMeta.version, 4);
  assert.deepEqual(migratedMeta.categories, [
    '前端与 UI 设计',
    '浏览器与逆向调试',
    '代码审查与开发效率',
    '系统编排与协作',
  ]);

  // If a v4 user explicitly deletes that category, normalization respects the deletion
  const v4WithoutReview = {
    version: 4,
    categories: ['前端与 UI 设计', '系统编排与协作'],
    skills: {},
    mcps: {},
  };
  const { meta: keptMeta, migrated: migratedAgain } = normalizeMetadata(v4WithoutReview);
  assert.equal(migratedAgain, false);
  assert.deepEqual(keptMeta.categories, ['前端与 UI 设计', '系统编排与协作']);
});

test('createCatalogEngine aligns multi-skill plugin siblings and caches repeated scans', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'smm-test-'));
  try {
    const homeDir = path.join(tmpRoot, 'home');
    const pluginRoot = path.join(homeDir, '.gemini', 'config', 'plugins', 'acme-review');
    const skills = [
      {
        dir: 'acme-review',
        desc: 'Review code diffs for bugs and security issues.',
      },
      {
        dir: 'acme-help',
        desc: 'Quick reference card for acme commands.',
      },
      {
        dir: 'acme-pr',
        desc: 'Open a GitHub PR and run review loops.',
      },
    ];

    for (const s of skills) {
      const sDir = path.join(pluginRoot, 'skills', s.dir);
      fs.mkdirSync(sDir, { recursive: true });
      fs.writeFileSync(
        path.join(sDir, 'SKILL.md'),
        `---\nname: ${s.dir}\ndescription: ${s.desc}\n---\n# ${s.dir}\n`,
        'utf8'
      );
    }

    const metaPath = path.join(tmpRoot, 'data', 'metadata.json');
    const engine = createCatalogEngine({
      homeDir,
      metaPath,
      mcpConfigPath: path.join(homeDir, '.gemini', 'config', 'mcp_config.json'),
      mcpCacheDir: path.join(homeDir, '.gemini', 'antigravity', 'mcp'),
    });

    const first = engine.scanCatalog();
    assert.equal(first.skills.length, 3);
    for (const s of first.skills) {
      assert.equal(s.category, '代码审查与开发效率', `expected ${s.name} to align with plugin consensus`);
    }

    // Re-running with skipRescan should return identical catalog quickly
    const second = engine.scanCatalog({ skipRescan: true });
    assert.equal(second.skills.length, 3);
    assert.equal(second.categories.includes('代码审查与开发效率'), true);
    assert.equal(DEFAULT_CATEGORIES.includes('代码审查与开发效率'), true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('createCatalogEngine reclassifies unacknowledged 未分类 entries without touching acknowledged user choices', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'smm-reclass-'));
  try {
    const homeDir = path.join(tmpRoot, 'home');
    const pluginRoot = path.join(homeDir, '.gemini', 'config', 'plugins', 'ponytail');
    for (const name of ['ponytail-review', 'ponytail-audit']) {
      const sDir = path.join(pluginRoot, 'skills', name);
      fs.mkdirSync(sDir, { recursive: true });
      fs.writeFileSync(
        path.join(sDir, 'SKILL.md'),
        `---\nname: ${name}\ndescription: Review code quality.\n---\n`,
        'utf8'
      );
    }

    const metaPath = path.join(tmpRoot, 'metadata.json');
    fs.writeFileSync(
      metaPath,
      JSON.stringify({
        version: 3,
        categories: ['前端与 UI 设计', '系统编排与协作'],
        skills: {
          'ponytail-review': { category: '未分类', customNote: '', acknowledged: false },
          'ponytail-audit': { category: '系统编排与协作', customNote: 'keep me', acknowledged: true },
        },
        mcps: {},
      }),
      'utf8'
    );

    const engine = createCatalogEngine({
      homeDir,
      metaPath,
      mcpConfigPath: path.join(homeDir, '.gemini', 'config', 'mcp_config.json'),
      mcpCacheDir: path.join(homeDir, '.gemini', 'antigravity', 'mcp'),
    });

    const data = engine.scanCatalog();
    const rev = data.skills.find((s) => s.name === 'ponytail-review');
    const aud = data.skills.find((s) => s.name === 'ponytail-audit');
    assert.equal(rev.category, '代码审查与开发效率');
    assert.equal(aud.category, '系统编排与协作');
    assert.equal(aud.customNote, 'keep me');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('normalizeMetadata sanitizes malformed categories, order, settings, and entries', () => {
  const raw = {
    version: 4,
    categories: ['前端与 UI 设计', null, '前端与 UI 设计', '', 123, '系统编排与协作'],
    skills: {
      ok: { category: '系统编排与协作', customNote: 'note', acknowledged: true },
      broken: null,
      noCat: { customNote: 42, acknowledged: true },
      primitive: 'oops',
    },
    mcps: [],
    order: { skills: ['ok', null, 'ok', 5], mcps: 'bad', plugins: [] },
    settings: ['not', 'object'],
  };
  const { meta } = normalizeMetadata(raw);
  assert.deepEqual(meta.categories, ['前端与 UI 设计', '系统编排与协作']);
  assert.deepEqual(meta.skills, {
    ok: { category: '系统编排与协作', customNote: 'note', acknowledged: true },
    noCat: { category: '未分类', customNote: '', acknowledged: false },
  });
  assert.deepEqual(meta.mcps, {});
  assert.deepEqual(meta.order, { skills: ['ok'], mcps: [], plugins: [] });
  assert.equal(meta.settings.language, 'zh');
});

test('createCatalogEngine recovers malformed metadata entries without crashing', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'smm-malformed-'));
  try {
    const homeDir = path.join(tmpRoot, 'home');
    const skillDir = path.join(homeDir, '.gemini', 'config', 'skills', 'ponytail-review');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: ponytail-review\ndescription: Review code quality.\n---\n',
      'utf8'
    );

    const metaPath = path.join(tmpRoot, 'metadata.json');
    fs.writeFileSync(
      metaPath,
      JSON.stringify({
        version: 4,
        categories: ['前端与 UI 设计', null],
        skills: {
          'ponytail-review': { category: null, customNote: 123, acknowledged: true },
          broken: null,
        },
        mcps: { broken: 'nope' },
        order: { skills: [null, 'ponytail-review'] },
      }),
      'utf8'
    );

    const engine = createCatalogEngine({
      homeDir,
      metaPath,
      mcpConfigPath: path.join(homeDir, '.gemini', 'config', 'mcp_config.json'),
      mcpCacheDir: path.join(homeDir, '.gemini', 'antigravity', 'mcp'),
    });

    const data = engine.scanCatalog();
    const review = data.skills.find((s) => s.name === 'ponytail-review');
    assert.ok(review);
    assert.equal(review.category, '代码审查与开发效率');
    assert.equal(data.categories.includes(null), false);
    assert.equal(data.mcps.some((m) => m.name === 'broken'), false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
