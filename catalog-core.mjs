import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  DEFAULT_CATEGORIES,
  DEFAULT_SETTINGS,
  DEFAULT_SKILL_META,
  DEFAULT_MCP_META,
  inferCategory,
  buildAutoMcpNote,
} from './default-catalog.mjs';

const CURRENT_META_VERSION = 4;

export function parseFrontmatter(content) {
  const head = content.length > 8192 ? content.slice(0, 8192) : content;
  const match = head.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return {};
  const lines = match[1].split(/\r?\n/);

  let name = '';
  let desc = '';

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const nameMatch = line.match(/^name:\s*(.+)$/);
    if (nameMatch) {
      name = nameMatch[1].trim().replace(/^["']|["']$/g, '');
      continue;
    }

    const descStart = line.match(/^description:\s*(.*)$/);
    if (descStart) {
      const rest = descStart[1].trim();
      if (rest === '>-' || rest === '>' || rest === '|' || rest === '|-') {
        const blockLines = [];
        for (let j = i + 1; j < lines.length; j++) {
          const nextLine = lines[j];
          if (/^[a-zA-Z0-9_-]+:\s*/.test(nextLine) && !/^\s/.test(nextLine)) {
            break;
          }
          blockLines.push(nextLine.trim());
          i = j;
        }
        desc = blockLines.filter(Boolean).join(' ').trim();
      } else if (rest === '') {
        const blockLines = [];
        for (let j = i + 1; j < lines.length; j++) {
          const nextLine = lines[j];
          if (!/^\s+/.test(nextLine)) break;
          blockLines.push(nextLine.trim());
          i = j;
        }
        desc = blockLines.filter(Boolean).join(' ').trim();
      } else {
        desc = rest.replace(/^["']|["']$/g, '');
      }
    }
  }

  return { name, description: desc };
}

function isDirEntry(parentDir, entry) {
  if (entry.isDirectory()) return true;
  if (entry.isSymbolicLink()) {
    try {
      return fs.statSync(path.join(parentDir, entry.name)).isDirectory();
    } catch {
      return false;
    }
  }
  return false;
}

export function sortByOrder(items, orderList, keyFn = (x) => x.name) {
  if (!Array.isArray(orderList) || orderList.length === 0) return items;
  const rank = new Map();
  orderList.forEach((id, idx) => rank.set(id, idx));
  return [...items].sort((a, b) => {
    const ra = rank.has(keyFn(a)) ? rank.get(keyFn(a)) : Number.MAX_SAFE_INTEGER;
    const rb = rank.has(keyFn(b)) ? rank.get(keyFn(b)) : Number.MAX_SAFE_INTEGER;
    return ra - rb;
  });
}

export function createInitialMetadata() {
  const skills = {};
  for (const [name, info] of Object.entries(DEFAULT_SKILL_META)) {
    skills[name] = { category: info.category, customNote: '', acknowledged: true };
  }
  const mcps = {};
  for (const [name, info] of Object.entries(DEFAULT_MCP_META)) {
    mcps[name] = { category: info.category, customNote: '', acknowledged: true };
  }
  return {
    version: CURRENT_META_VERSION,
    categories: [...DEFAULT_CATEGORIES],
    skills,
    mcps,
    order: {
      skills: [],
      mcps: [],
      plugins: [],
    },
    settings: { ...DEFAULT_SETTINGS },
  };
}

function sanitizeStringList(list) {
  if (!Array.isArray(list)) return [];
  return [...new Set(list.filter((item) => typeof item === 'string' && item.length > 0))];
}

function normalizeEntries(rawMap) {
  const out = {};
  if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) return out;
  for (const [name, value] of Object.entries(rawMap)) {
    if (!name || name === '__proto__' || name === 'constructor' || name === 'prototype') continue;
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const hasCategory = typeof value.category === 'string';
    out[name] = {
      category: hasCategory ? value.category : '未分类',
      customNote: typeof value.customNote === 'string' ? value.customNote : '',
      acknowledged: hasCategory && value.acknowledged !== false,
    };
  }
  return out;
}

export function normalizeMetadata(raw) {
  const settings = {
    ...DEFAULT_SETTINGS,
    ...(raw?.settings && typeof raw.settings === 'object' && !Array.isArray(raw.settings)
      ? raw.settings
      : {}),
  };
  if (!Array.isArray(settings.extraSkillDirs)) settings.extraSkillDirs = [];

  const order = {
    skills: sanitizeStringList(raw?.order?.skills),
    mcps: sanitizeStringList(raw?.order?.mcps),
    plugins: sanitizeStringList(raw?.order?.plugins),
  };

  let categories =
    Array.isArray(raw?.categories) && raw.categories.length > 0
      ? sanitizeStringList(raw.categories)
      : [...DEFAULT_CATEGORIES];
  if (categories.length === 0) categories = [...DEFAULT_CATEGORIES];

  const prevVersion = Number(raw?.version || 0);
  let migrated = false;
  if (prevVersion < CURRENT_META_VERSION) {
    if (!categories.includes('代码审查与开发效率')) {
      const anchor = categories.indexOf('浏览器与逆向调试');
      if (anchor !== -1) {
        categories.splice(anchor + 1, 0, '代码审查与开发效率');
      } else {
        categories.push('代码审查与开发效率');
      }
    }
    migrated = true;
  }

  return {
    meta: {
      version: CURRENT_META_VERSION,
      categories,
      skills: normalizeEntries(raw?.skills),
      mcps: normalizeEntries(raw?.mcps),
      order,
      settings,
    },
    migrated,
  };
}

function atomicWriteFileSync(targetPath, content) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

/**
 * Create a cached, testable Skill & MCP catalog engine.
 */
export function createCatalogEngine({
  homeDir = os.homedir(),
  metaPath,
  bundledMetaPath = '',
  mcpConfigPath = path.join(homeDir, '.gemini', 'config', 'mcp_config.json'),
  mcpCacheDir = path.join(homeDir, '.gemini', 'antigravity', 'mcp'),
} = {}) {
  if (!metaPath) {
    throw new Error('metaPath is required');
  }

  const frontmatterCache = new Map(); // filePath -> { mtimeMs, size, parsed }
  const jsonFileCache = new Map(); // filePath -> { mtimeMs, size, data }
  const mcpDirCache = new Map(); // dirPath -> { mtimeMs, info }
  const skillDirCache = new Map(); // dirPath -> { mtimeMs, key, results }
  let metadataCache = null; // { mtimeMs, size, data }
  let rawScanCache = null; // { showBuiltin, showPlugin, extraKey, rawSkills, rawMcps }

  function resolveUserPath(p) {
    const trimmed = String(p || '').trim();
    if (!trimmed) return '';
    if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
      return path.join(homeDir, trimmed.slice(2));
    }
    return trimmed;
  }

  function readJsonCached(filePath) {
    let st;
    try {
      st = fs.statSync(filePath);
    } catch {
      jsonFileCache.delete(filePath);
      return null;
    }
    const cached = jsonFileCache.get(filePath);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.data;
    }
    try {
      const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      jsonFileCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, data });
      return data;
    } catch {
      jsonFileCache.delete(filePath);
      return null;
    }
  }

  function readFrontmatterCached(filePath) {
    let st;
    try {
      st = fs.statSync(filePath);
    } catch {
      frontmatterCache.delete(filePath);
      return {};
    }
    const cached = frontmatterCache.get(filePath);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.parsed;
    }
    let fd;
    try {
      fd = fs.openSync(filePath, 'r');
      const len = Math.min(st.size, 8192);
      const buf = Buffer.allocUnsafe(len);
      const bytesRead = fs.readSync(fd, buf, 0, len, 0);
      fs.closeSync(fd);
      fd = undefined;
      const parsed = parseFrontmatter(buf.toString('utf8', 0, bytesRead));
      frontmatterCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, parsed });
      return parsed;
    } catch {
      frontmatterCache.delete(filePath);
      return {};
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {}
      }
    }
  }

  function loadMetadata() {
    if (!fs.existsSync(metaPath)) {
      if (metaPath !== bundledMetaPath && bundledMetaPath && fs.existsSync(bundledMetaPath)) {
        try {
          const { meta: seeded } = normalizeMetadata(
            JSON.parse(fs.readFileSync(bundledMetaPath, 'utf8'))
          );
          saveMetadata(seeded);
          return structuredClone(seeded);
        } catch {
          // fall through to initial metadata
        }
      }
      const initial = createInitialMetadata();
      saveMetadata(initial);
      return structuredClone(initial);
    }

    try {
      const st = fs.statSync(metaPath);
      if (metadataCache && metadataCache.mtimeMs === st.mtimeMs && metadataCache.size === st.size) {
        return structuredClone(metadataCache.data);
      }
      const raw = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      const { meta, migrated } = normalizeMetadata(raw);
      if (migrated) {
        saveMetadata(meta);
      } else {
        metadataCache = { mtimeMs: st.mtimeMs, size: st.size, data: structuredClone(meta) };
      }
      return meta;
    } catch {
      const fallback = createInitialMetadata();
      return fallback;
    }
  }

  function saveMetadata(meta) {
    const serialized = JSON.stringify(meta, null, 2);
    atomicWriteFileSync(metaPath, serialized);
    try {
      const st = fs.statSync(metaPath);
      metadataCache = { mtimeMs: st.mtimeMs, size: st.size, data: structuredClone(meta) };
    } catch {
      metadataCache = null;
    }
  }

  function scanSkillsDir(dir, source, pluginName) {
    if (!dir) return [];
    let dirStat;
    try {
      dirStat = fs.statSync(dir);
      if (!dirStat.isDirectory()) return [];
    } catch {
      skillDirCache.delete(dir);
      return [];
    }

    const cacheKey = `${source}:${pluginName}`;
    const cachedDir = skillDirCache.get(dir);
    // Validate dir mtime AND check individual file mtimes via readFrontmatterCached
    // Even if dir mtime didn't change (e.g. SKILL.md content edited in place), we still validate SKILL.md stat cheaply.
    let entries;
    if (cachedDir && cachedDir.mtimeMs === dirStat.mtimeMs && cachedDir.key === cacheKey) {
      const results = [];
      let stale = false;
      for (const item of cachedDir.entries) {
        const activeMd = path.join(item.skillDir, 'SKILL.md');
        const disabledMd = path.join(item.skillDir, 'SKILL.md.disabled');
        let targetFile = '';
        let disabled = false;
        if (fs.existsSync(activeMd)) {
          targetFile = activeMd;
        } else if (fs.existsSync(disabledMd)) {
          targetFile = disabledMd;
          disabled = true;
        } else {
          stale = true;
          break;
        }
        if (targetFile !== item.path) {
          stale = true;
          break;
        }
        const meta = readFrontmatterCached(targetFile);
        results.push({
          name: meta.name || item.dirName,
          description: meta.description || '',
          source,
          pluginName: pluginName || '',
          path: targetFile,
          skillDir: item.skillDir,
          disabled,
          canToggle: source === 'custom',
        });
      }
      if (!stale) return results;
    }

    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return [];
    }

    const results = [];
    const cachedEntries = [];
    for (const entry of entries) {
      if (!isDirEntry(dir, entry)) continue;
      const skillDir = path.join(dir, entry.name);
      const activeMd = path.join(skillDir, 'SKILL.md');
      const disabledMd = path.join(skillDir, 'SKILL.md.disabled');

      let targetFile = '';
      let disabled = false;
      if (fs.existsSync(activeMd)) {
        targetFile = activeMd;
      } else if (fs.existsSync(disabledMd)) {
        targetFile = disabledMd;
        disabled = true;
      } else {
        continue;
      }

      const meta = readFrontmatterCached(targetFile);
      cachedEntries.push({ dirName: entry.name, skillDir, path: targetFile });
      results.push({
        name: meta.name || entry.name,
        description: meta.description || '',
        source,
        pluginName: pluginName || '',
        path: targetFile,
        skillDir,
        disabled,
        canToggle: source === 'custom',
      });
    }

    skillDirCache.set(dir, { mtimeMs: dirStat.mtimeMs, key: cacheKey, entries: cachedEntries });
    return results;
  }

  function inspectMcpCacheDir(cacheFolderName) {
    const dir = path.join(mcpCacheDir, cacheFolderName);
    let dirStat;
    try {
      dirStat = fs.statSync(dir);
      if (!dirStat.isDirectory()) {
        return { toolCount: 0, sampleTools: [], toolDescriptions: [], instructionsSnippet: '' };
      }
    } catch {
      mcpDirCache.delete(dir);
      return { toolCount: 0, sampleTools: [], toolDescriptions: [], instructionsSnippet: '' };
    }

    const cached = mcpDirCache.get(dir);
    if (cached && cached.mtimeMs === dirStat.mtimeMs) {
      return cached.info;
    }

    const toolNames = [];
    const toolDescriptions = [];
    let instructionsSnippet = '';

    try {
      for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!f.isFile()) continue;
        if (f.name === 'instructions.md') {
          const raw = fs.readFileSync(path.join(dir, f.name), 'utf8').slice(0, 1024);
          instructionsSnippet = raw.replace(/^#.*$/gm, '').replace(/\s+/g, ' ').trim().slice(0, 160);
        } else if (f.name.endsWith('.json')) {
          const tName = f.name.slice(0, -5);
          toolNames.push(tName);
          if (toolDescriptions.length < 3) {
            const parsed = readJsonCached(path.join(dir, f.name));
            if (parsed?.description) {
              toolDescriptions.push(String(parsed.description).split(/[.。\n]/)[0].trim());
            }
          }
        }
      }
    } catch {
      // ignore
    }

    const info = {
      toolCount: toolNames.length,
      sampleTools: toolNames.slice(0, 6),
      toolDescriptions,
      instructionsSnippet,
    };
    mcpDirCache.set(dir, { mtimeMs: dirStat.mtimeMs, info });
    return info;
  }

  function scanRawMcpConfigs(includePlugin) {
    const mcps = [];
    const matchedCacheFolders = new Set();

    const customCfg = readJsonCached(mcpConfigPath);
    if (customCfg?.mcpServers && typeof customCfg.mcpServers === 'object') {
      for (const [name, info] of Object.entries(customCfg.mcpServers)) {
        const cacheInfo = inspectMcpCacheDir(name);
        if (cacheInfo.toolCount > 0 || fs.existsSync(path.join(mcpCacheDir, name))) {
          matchedCacheFolders.add(name);
        }
        mcps.push({
          id: `custom:${name}`,
          name,
          source: 'custom',
          pluginName: '',
          pluginDescription: '',
          command: info?.command || '',
          args: Array.isArray(info?.args) ? info.args : [],
          serverUrl: info?.serverUrl || info?.url || '',
          disabled: Boolean(info?.disabled),
          canToggle: name !== 'skill-mcp-manager',
          ...cacheInfo,
        });
      }
    }

    const pluginsDir = path.join(homeDir, '.gemini', 'config', 'plugins');
    if (includePlugin && fs.existsSync(pluginsDir)) {
      for (const p of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
        if (!isDirEntry(pluginsDir, p)) continue;
        const pj = readJsonCached(path.join(pluginsDir, p.name, 'plugin.json'));
        const pluginDescription = pj?.description || '';

        const candidateFiles = [
          path.join(pluginsDir, p.name, 'mcp_config.json'),
          path.join(pluginsDir, p.name, '.antigravity-plugin', 'mcp_config.json'),
        ];
        const seenServers = new Set();
        for (const f of candidateFiles) {
          const cfg = readJsonCached(f);
          if (!cfg?.mcpServers || typeof cfg.mcpServers !== 'object') continue;
          for (const [name, info] of Object.entries(cfg.mcpServers)) {
            if (seenServers.has(name)) continue;
            seenServers.add(name);

            const namespaced = `${p.name}_${name}`;
            const cacheFolder = fs.existsSync(path.join(mcpCacheDir, namespaced)) ? namespaced : name;
            matchedCacheFolders.add(cacheFolder);
            const cacheInfo = inspectMcpCacheDir(cacheFolder);

            mcps.push({
              id: `plugin:${p.name}:${name}`,
              name,
              source: 'plugin',
              pluginName: p.name,
              pluginDescription,
              command: info?.command || '',
              args: Array.isArray(info?.args) ? info.args : [],
              serverUrl: info?.serverUrl || info?.url || '',
              disabled: Boolean(info?.disabled),
              canToggle: false,
              ...cacheInfo,
            });
          }
        }
      }
    }

    if (fs.existsSync(mcpCacheDir)) {
      for (const entry of fs.readdirSync(mcpCacheDir, { withFileTypes: true })) {
        if (!isDirEntry(mcpCacheDir, entry)) continue;
        if (matchedCacheFolders.has(entry.name)) continue;
        const cacheInfo = inspectMcpCacheDir(entry.name);
        mcps.push({
          id: `discovered:${entry.name}`,
          name: entry.name,
          source: 'discovered',
          pluginName: '',
          pluginDescription: '',
          command: '',
          args: [],
          serverUrl: '',
          disabled: false,
          canToggle: false,
          ...cacheInfo,
        });
      }
    }

    return mcps;
  }

  function scanRawItems(settings) {
    const extraKey = (settings.extraSkillDirs || []).join('|');
    const rawSkills = [];
    rawSkills.push(...scanSkillsDir(path.join(homeDir, '.gemini', 'config', 'skills'), 'custom', ''));
    rawSkills.push(...scanSkillsDir(path.join(homeDir, '.gemini', 'antigravity', 'skills'), 'custom', ''));

    for (const extraDir of settings.extraSkillDirs || []) {
      const resolved = resolveUserPath(extraDir);
      if (resolved) {
        rawSkills.push(...scanSkillsDir(resolved, 'custom', ''));
      }
    }

    const pluginsDir = path.join(homeDir, '.gemini', 'config', 'plugins');
    if (settings.showPlugin && fs.existsSync(pluginsDir)) {
      for (const p of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
        if (!isDirEntry(pluginsDir, p)) continue;
        const pSkills = path.join(pluginsDir, p.name, 'skills');
        rawSkills.push(...scanSkillsDir(pSkills, 'plugin', p.name));
      }
    }

    if (settings.showBuiltin) {
      rawSkills.push(
        ...scanSkillsDir(path.join(homeDir, '.gemini', 'antigravity', 'builtin', 'skills'), 'builtin', '')
      );
    }

    const rawMcps = scanRawMcpConfigs(settings.showPlugin);
    rawScanCache = {
      showBuiltin: Boolean(settings.showBuiltin),
      showPlugin: Boolean(settings.showPlugin),
      extraKey,
      rawSkills,
      rawMcps,
    };
    return rawScanCache;
  }

  function getRawItems(settings, skipRescan = false) {
    const extraKey = (settings.extraSkillDirs || []).join('|');
    if (
      skipRescan &&
      rawScanCache &&
      rawScanCache.showBuiltin === Boolean(settings.showBuiltin) &&
      rawScanCache.showPlugin === Boolean(settings.showPlugin) &&
      rawScanCache.extraKey === extraKey
    ) {
      return rawScanCache;
    }
    return scanRawItems(settings);
  }

  function scanCatalog({ skipRescan = false } = {}) {
    const meta = loadMetadata();
    const { settings } = meta;
    let metaDirty = false;
    const newlyDetected = [];

    const { rawSkills, rawMcps } = getRawItems(settings, skipRescan);

    // Deduplicate skills by precedence (custom > plugin > builtin)
    const seenSkills = new Set();
    const uniqueRawSkills = [];
    for (const s of rawSkills) {
      if (seenSkills.has(s.name)) continue;
      seenSkills.add(s.name);
      uniqueRawSkills.push(s);
    }

    // Pass 1: resolve initial categories for both skills & mcps
    const skillDrafts = uniqueRawSkills.map((s) => {
      const def = DEFAULT_SKILL_META[s.name];
      const saved = meta.skills[s.name];
      const isNew = !saved;
      const canReclassifyUnacked =
        Boolean(saved && saved.acknowledged === false && saved.category === '未分类');

      let category = '';
      if (saved?.category && !canReclassifyUnacked) {
        category = saved.category;
      } else if (def?.category) {
        category = def.category;
      } else {
        category = inferCategory(s.name, s.description, s.pluginName);
      }

      return {
        raw: s,
        def,
        saved,
        isNew,
        canReclassifyUnacked,
        hasPinnedCategory: Boolean((saved?.category && !canReclassifyUnacked) || def?.category),
        category,
      };
    });

    const mcpDrafts = rawMcps.map((m) => {
      const def = DEFAULT_MCP_META[m.name] || DEFAULT_MCP_META[m.pluginName];
      const saved = meta.mcps[m.name];
      const isNew = !saved;
      const canReclassifyUnacked =
        Boolean(saved && saved.acknowledged === false && saved.category === '未分类');
      const autoText = `${m.command} ${m.serverUrl} ${m.pluginDescription} ${(m.sampleTools || []).join(' ')} ${(m.toolDescriptions || []).join(' ')} ${m.instructionsSnippet || ''}`;

      let category = '';
      if (saved?.category && !canReclassifyUnacked) {
        category = saved.category;
      } else if (def?.category) {
        category = def.category;
      } else {
        category = inferCategory(m.name, autoText, m.pluginName);
      }

      return {
        raw: m,
        def,
        saved,
        isNew,
        canReclassifyUnacked,
        hasPinnedCategory: Boolean((saved?.category && !canReclassifyUnacked) || def?.category),
        category,
      };
    });

    // Pass 2: Plugin-level sibling cohesion (align unpinned new items from the same plugin)
    const pluginScores = new Map(); // pluginName -> Map<category, weight>
    for (const draft of [...skillDrafts, ...mcpDrafts]) {
      if (draft.raw.source !== 'plugin' || !draft.raw.pluginName) continue;
      if (!draft.category || draft.category === '未分类') continue;
      let catMap = pluginScores.get(draft.raw.pluginName);
      if (!catMap) {
        catMap = new Map();
        pluginScores.set(draft.raw.pluginName, catMap);
      }
      const weight = draft.hasPinnedCategory ? 3 : 1;
      catMap.set(draft.category, (catMap.get(draft.category) || 0) + weight);
    }

    const pluginConsensus = new Map();
    for (const [pName, catMap] of pluginScores.entries()) {
      let topCat = '';
      let topWeight = 0;
      for (const [cat, w] of catMap.entries()) {
        if (w > topWeight) {
          topWeight = w;
          topCat = cat;
        }
      }
      if (topCat) pluginConsensus.set(pName, topCat);
    }

    for (const draft of [...skillDrafts, ...mcpDrafts]) {
      if (draft.raw.source !== 'plugin' || !draft.raw.pluginName) continue;
      if (draft.hasPinnedCategory) continue;
      if (!draft.isNew && !draft.canReclassifyUnacked) continue;
      const consensus = pluginConsensus.get(draft.raw.pluginName);
      if (consensus) {
        draft.category = consensus;
      }
    }

    // Pass 3: Materialize slim payloads & persist new/reclassified entries
    let skills = skillDrafts.map((d) => {
      const { raw: s, def, saved, isNew, canReclassifyUnacked, category } = d;

      if (isNew) {
        meta.skills[s.name] = { category, customNote: '', acknowledged: false };
        metaDirty = true;
        newlyDetected.push({ kind: 'skill', name: s.name, category });
      } else if (canReclassifyUnacked && category !== saved.category) {
        meta.skills[s.name] = { ...saved, category };
        metaDirty = true;
        newlyDetected.push({ kind: 'skill', name: s.name, category });
      } else if (saved.acknowledged === false) {
        newlyDetected.push({ kind: 'skill', name: s.name, category });
      }

      if (category !== '未分类' && !meta.categories.includes(category)) {
        meta.categories.push(category);
        metaDirty = true;
      }

      const defaultNoteZh = def?.defaultNote || s.description || '暂无默认说明';
      const defaultNoteEn = s.description || def?.defaultNote || 'No description available.';
      const defaultNote = settings.language === 'en' ? defaultNoteEn : defaultNoteZh;
      const customNote = (saved?.customNote || '').trim();

      return {
        name: s.name,
        description: s.description,
        source: s.source,
        pluginName: s.pluginName,
        path: s.path,
        disabled: s.disabled,
        canToggle: s.canToggle,
        category,
        defaultNote,
        customNote,
        displayNote: customNote || defaultNote,
        hasCustomNote: Boolean(customNote),
        isNew: isNew || saved?.acknowledged === false,
      };
    });

    skills = sortByOrder(skills, meta.order.skills);

    let mcps = mcpDrafts.map((d) => {
      const { raw: m, def, saved, isNew, canReclassifyUnacked, category } = d;
      const endpoint = m.serverUrl || [m.command, ...(m.args || [])].filter(Boolean).join(' ');

      if (isNew) {
        meta.mcps[m.name] = { category, customNote: '', acknowledged: false };
        metaDirty = true;
        newlyDetected.push({ kind: 'mcp', name: m.name, category });
      } else if (canReclassifyUnacked && category !== saved.category) {
        meta.mcps[m.name] = { ...saved, category };
        metaDirty = true;
        newlyDetected.push({ kind: 'mcp', name: m.name, category });
      } else if (saved.acknowledged === false) {
        newlyDetected.push({ kind: 'mcp', name: m.name, category });
      }

      if (category !== '未分类' && !meta.categories.includes(category)) {
        meta.categories.push(category);
        metaDirty = true;
      }

      const defaultNoteZh =
        def?.defaultNote ||
        buildAutoMcpNote({
          name: m.name,
          pluginDescription: m.pluginDescription,
          toolNames: m.sampleTools,
          toolDescriptions: m.toolDescriptions,
          instructionsSnippet: m.instructionsSnippet,
          endpoint,
          lang: 'zh',
        });
      const defaultNoteEn =
        def?.defaultNoteEn ||
        buildAutoMcpNote({
          name: m.name,
          pluginDescription: m.pluginDescription,
          toolNames: m.sampleTools,
          toolDescriptions: m.toolDescriptions,
          instructionsSnippet: m.instructionsSnippet,
          endpoint,
          lang: 'en',
        });

      const defaultNote = settings.language === 'en' ? defaultNoteEn : defaultNoteZh;
      const customNote = (saved?.customNote || '').trim();

      return {
        id: m.id,
        name: m.name,
        source: m.source,
        pluginName: m.pluginName,
        command: m.command,
        args: m.args,
        serverUrl: m.serverUrl,
        disabled: m.disabled,
        canToggle: m.canToggle,
        toolCount: m.toolCount,
        sampleTools: m.sampleTools,
        category,
        defaultNote,
        customNote,
        displayNote: customNote || defaultNote,
        hasCustomNote: Boolean(customNote),
        isNew: isNew || saved?.acknowledged === false,
      };
    });

    mcps = sortByOrder(mcps, meta.order.mcps);

    if (metaDirty) {
      saveMetadata(meta);
    }

    return {
      skills,
      mcps,
      categories: meta.categories,
      order: meta.order,
      settings,
      newlyDetected,
      scannedAt: new Date().toISOString(),
    };
  }

  function findSkillDir(skillName) {
    const meta = loadMetadata();
    const { rawSkills } = getRawItems(meta.settings, true);
    const match = rawSkills.find((s) => s.name === skillName);
    return match ? { skillDir: match.skillDir, canToggle: match.canToggle } : null;
  }

  return {
    loadMetadata,
    saveMetadata,
    scanCatalog,
    findSkillDir,
    invalidateScanCache: (deep = false) => {
      rawScanCache = null;
      if (deep) {
        skillDirCache.clear();
        mcpDirCache.clear();
      }
    },
  };
}
