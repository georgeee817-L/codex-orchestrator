import fs from 'node:fs';
import path from 'node:path';

const WIN_RESERVED_RE = /^(con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])(\..*)?$/i;
const WIN_ILLEGAL_CHARS_RE = /[<>:"|?*\x00-\x1f]/;

/**
 * Normalize and validate a relative file path against traversal, absolute paths,
 * ADS colons, illegal Windows chars, `.git` tampering, and reserved device names.
 * Preserves original casing.
 */
export function normalizeRelPath(relPath) {
  if (typeof relPath !== 'string') {
    throw new Error('Relative path must be a string');
  }
  if (relPath.includes('\0')) {
    throw new Error('Relative path contains NUL byte');
  }
  if (!relPath || !relPath.trim()) {
    throw new Error('Relative path cannot be empty');
  }
  const slashNorm = relPath.replace(/\\/g, '/');
  if (slashNorm.startsWith('/') || /^[A-Za-z]:/.test(slashNorm) || slashNorm.startsWith('//')) {
    throw new Error(`Absolute or drive path is not allowed: ${relPath}`);
  }
  const stripped = slashNorm.replace(/^(\.\/)+/, '');
  if (!stripped || stripped === '.') {
    throw new Error(`Path cannot refer to repository root: ${relPath}`);
  }
  const parts = stripped.split('/');
  const cleanParts = [];
  for (const seg of parts) {
    if (!seg || seg === '.') {
      throw new Error(`Invalid empty or dot segment in path: ${relPath}`);
    }
    if (seg === '..') {
      throw new Error(`Parent traversal (..) is not allowed: ${relPath}`);
    }
    if (WIN_ILLEGAL_CHARS_RE.test(seg)) {
      throw new Error(`Illegal Windows filename character (e.g. ':' / ADS / control char): ${relPath}`);
    }
    if (seg.toLowerCase() === '.git') {
      throw new Error(`.git path is forbidden: ${relPath}`);
    }
    if (WIN_RESERVED_RE.test(seg)) {
      throw new Error(`Windows reserved device name is not allowed: ${relPath}`);
    }
    if (/[\s.]$/.test(seg)) {
      throw new Error(`Trailing space or dot in segment is not allowed: ${relPath}`);
    }
    cleanParts.push(seg);
  }
  return cleanParts.join('/');
}

/** Exact normalized path string (case-preserving). */
export function pathExact(relPath) {
  return normalizeRelPath(relPath);
}

/** Detect paths that collide only by case on case-insensitive filesystems. */
export function assertNoCaseCollisions(paths) {
  const seen = new Map();
  for (const p of paths) {
    const norm = normalizeRelPath(p);
    const lower = norm.toLowerCase();
    const prev = seen.get(lower);
    if (prev && prev !== norm) {
      throw new Error(`Case collision detected between '${prev}' and '${norm}'`);
    }
    seen.set(lower, norm);
  }
}

export function isContained(realRoot, candidate) {
  const rel = path.relative(realRoot, candidate);
  if (!rel) return true;
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
    return false;
  }
  return true;
}

/** Assert directory path itself and all existing ancestor components contain no symlink/junction. */
export function assertDirRealNoLinks(dirPath) {
  const abs = path.resolve(dirPath);
  const st = fs.lstatSync(abs);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`Directory cannot be a symlink or junction: ${dirPath}`);
  }
  const real = fs.realpathSync(abs);
  const normalizedAbs =
    process.platform === 'darwin' && /^\/(var|tmp|etc)(\/|$)/.test(abs)
      ? `/private${abs}`
      : abs;
  const eq = process.platform === 'win32'
    ? real.toLowerCase() === normalizedAbs.toLowerCase()
    : real === normalizedAbs;
  if (!eq) {
    throw new Error(`Directory ancestor contains symlink or junction (${abs} -> ${real})`);
  }
  return real;
}

/**
 * Walk every path component from rootDir down to relPath and reject any symlink
 * or NTFS junction along the chain, or any realpath escaping realRoot.
 */
export function assertNoLinkEscape(rootDir, relPath) {
  const norm = normalizeRelPath(relPath);
  const realRoot = assertDirRealNoLinks(rootDir);
  const parts = norm.split('/');
  let current = realRoot;

  for (const seg of parts) {
    current = path.join(current, seg);
    let st;
    try {
      st = fs.lstatSync(current);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        break;
      }
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw new Error(`Symlink or junction detected along path: ${norm}`);
    }
    const realSeg = fs.realpathSync(current);
    if (!isContained(realRoot, realSeg)) {
      throw new Error(`Path escapes root boundary: ${norm}`);
    }
  }
  return path.resolve(realRoot, ...parts);
}

/** Validate relative path containment and check existing segments for symlink/junction escape. */
export function assertInsideRoot(rootDir, relPath) {
  const norm = normalizeRelPath(relPath);
  const realRoot = assertDirRealNoLinks(rootDir);
  const resolved = path.resolve(realRoot, ...norm.split('/'));
  if (!isContained(realRoot, resolved)) {
    throw new Error(`Resolved path escapes root: ${relPath}`);
  }
  assertNoLinkEscape(realRoot, norm);
  return { norm, resolved, realRoot };
}
