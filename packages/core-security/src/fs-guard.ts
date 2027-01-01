import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

// Filename sanitisation, path canonicalisation, disguised-executable shield.
const BAD_CHARS = /[\u0000-\u001f\u007f\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069<>:"|?*]/g;
const WIN_RESERVED = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?$/i;
const DOC_OR_MEDIA_EXTS = new Set([
  '.pdf', '.png', '.jpg', '.jpeg', '.webp', '.gif', '.txt', '.csv',
  '.mp4', '.mp3', '.docx', '.xlsx', '.pptx', '.svg', '.html', '.htm',
]);

function truncateToBytes(name: string, maxBytes: number): string {
  if (Buffer.byteLength(name, 'utf8') <= maxBytes) return name;
  const ext = path.extname(name).slice(0, 20);
  const extBytes = Buffer.byteLength(ext, 'utf8');
  let out = '';
  // Iterate code points so truncation never leaves a lone surrogate, and
  // count UTF-8 bytes (200 UTF-16 units of CJK is ~450 bytes on disk).
  for (const ch of name.slice(0, name.length - ext.length)) {
    if (Buffer.byteLength(out + ch, 'utf8') > maxBytes - extBytes) break;
    out += ch;
  }
  return out + ext;
}

export function sanitizeFileName(rawName: string): { name: string; spoofFlag: boolean } {
  const decoded = rawName.normalize('NFC');
  BAD_CHARS.lastIndex = 0;
  const hadBidiOrCtrl = BAD_CHARS.test(decoded);
  BAD_CHARS.lastIndex = 0;
  let cleaned = path.basename(decoded.replaceAll('\\', '/')).replace(BAD_CHARS, '_').trim();
  // Linear scans, not /[. ]+$/ (polynomial on long dot/space runs).
  // Leading dots are stripped too: ' .hidden' must not sanitize into a
  // dotfile that slips past resolveSafeDestination's dot-segment check.
  let end = cleaned.length;
  while (end > 0 && (cleaned[end - 1] === '.' || cleaned[end - 1] === ' ')) end--;
  cleaned = cleaned.slice(0, end);
  let start = 0;
  while (start < cleaned.length && cleaned[start] === '.') start++;
  cleaned = cleaned.slice(start).trim();
  if (!cleaned) {
    cleaned = `file-${crypto.randomBytes(4).toString('hex')}`;
  }
  if (WIN_RESERVED.test(cleaned)) cleaned = `_${cleaned}`;
  cleaned = truncateToBytes(cleaned, 200);
  const doubleExec = /\.(pdf|docx?|xlsx?|png|jpe?g|txt)\.(exe|scr|bat|cmd|msi|ps1|sh|app|apk|jar)$/i.test(cleaned);
  return { name: cleaned, spoofFlag: hadBidiOrCtrl || doubleExec };
}

/**
 * Resolve a peer-supplied relative path inside rootDir.
 * The caller owns percent-decoding (exactly once, at the HTTP layer);
 * encoded separators/traversal arriving here are rejected rather than
 * decoded again, so `%41.txt` and `A.txt` cannot collide. Dot-segments
 * (.git, .ssh, ...) are rejected: an inbox must never become a config dir.
 */
export async function resolveSafeDestination(rootDir: string, relativePath: string): Promise<string> {
  if (relativePath.includes('\0') || /%(2e|2f|5c|00)/i.test(relativePath)) {
    throw new Error('PATH_TRAVERSAL_REJECTED');
  }
  if (path.isAbsolute(relativePath) || /^[a-zA-Z]:/.test(relativePath)) {
    throw new Error('PATH_TRAVERSAL_REJECTED');
  }
  if (relativePath.length > 4096) throw new Error('PATH_TRAVERSAL_REJECTED');
  const realRoot = await fs.realpath(rootDir);
  const parts = relativePath.replaceAll('\\', '/').split('/').filter(Boolean);
  // Trim before the dot check: ' .git' sanitizes to '.git' if only the
  // raw prefix is examined. Depth is capped so a manifest cannot create
  // thousands of nested directories at commit time.
  if (parts.length === 0 || parts.length > 32
    || parts.some((p) => p.trimStart().startsWith('.'))) {
    throw new Error('PATH_TRAVERSAL_REJECTED');
  }
  const sanitizedParts = parts.map((p) => sanitizeFileName(p).name);
  if (sanitizedParts.some((p) => p.startsWith('.'))) {
    throw new Error('PATH_TRAVERSAL_REJECTED');
  }
  const candidate = path.resolve(realRoot, ...sanitizedParts);
  const rel = path.relative(realRoot, candidate);
  if (!rel || rel.startsWith('..' + path.sep) || rel === '..' || path.isAbsolute(rel)) {
    throw new Error('PATH_ESCAPE_BLOCKED');
  }
  // Reject symlinks / special files at any existing level. Check-then-use
  // still has a TOCTOU window; writers should open with O_NOFOLLOW where
  // the platform allows.
  let cursor = realRoot;
  for (const part of sanitizedParts) {
    cursor = path.join(cursor, part);
    try {
      const st = await fs.lstat(cursor);
      if (st.isSymbolicLink() || st.isFIFO() || st.isSocket()
        || st.isCharacterDevice() || st.isBlockDevice()) {
        throw new Error('UNSAFE_FILE_TYPE_BLOCKED');
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }
  return candidate;
}

export function detectDisguisedExecutable(fileName: string, headBytes: Buffer): boolean {
  // Judge the name as it will land on disk: sanitization strips trailing
  // dots/spaces, so 'x.pdf ' and 'x.pdf.' both become 'x.pdf' — checking
  // the raw extension would let an MZ payload through unflagged.
  const ext = path.extname(sanitizeFileName(fileName).name).toLowerCase();
  if (!DOC_OR_MEDIA_EXTS.has(ext) || headBytes.length < 2) return false;
  const isMz = headBytes[0] === 0x4d && headBytes[1] === 0x5a;
  if (headBytes.length < 4) return isMz;
  const isElf = headBytes[0] === 0x7f && headBytes[1] === 0x45 && headBytes[2] === 0x4c && headBytes[3] === 0x46;
  const isMachO =
    (headBytes[0] === 0xfe && headBytes[1] === 0xed && headBytes[2] === 0xfa) ||
    (headBytes[0] === 0xcf && headBytes[1] === 0xfa && headBytes[2] === 0xed && headBytes[3] === 0xfe) ||
    (headBytes[0] === 0xca && headBytes[1] === 0xfe && headBytes[2] === 0xba && headBytes[3] === 0xbe);
  const isOle = headBytes[0] === 0xd0 && headBytes[1] === 0xcf && headBytes[2] === 0x11 && headBytes[3] === 0xe0;
  const isShebang = headBytes[0] === 0x23 && headBytes[1] === 0x21;
  const isScriptSvg = (ext === '.svg' || ext === '.html' || ext === '.htm')
    && /<script/i.test(headBytes.toString('utf8'));
  return isMz || isElf || isMachO || isOle || isShebang || isScriptSvg;
}

// Note: on SSD/NVMe/flash, unlink does not guarantee physical erasure
// (wear-levelling). Rely on E2EE + 0600 staging perms, not overwrite claims.
//
// Commit never overwrites: link(2) fails with EEXIST if the destination
// exists, so conflict policy (rename/skip/prompt) stays with the caller
// instead of silently destroying a file.
export async function commitStagedFile(stagePath: string, finalPath: string): Promise<void> {
  await fs.chmod(stagePath, 0o600);
  await fs.mkdir(path.dirname(finalPath), { recursive: true, mode: 0o700 });
  try {
    await fs.link(stagePath, finalPath);
    await fs.unlink(stagePath);
    return;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') throw new Error('DESTINATION_EXISTS');
    if (code !== 'EXDEV' && code !== 'EPERM') throw err;
  }
  // Cross-device: copy into an O_EXCL temp file in the target directory
  // (0600 from creation, no symlink following, no world-readable window),
  // then link it into place.
  const tmp = `${finalPath}.part-${crypto.randomBytes(6).toString('hex')}`;
  try {
    const src = await fs.open(stagePath, 'r');
    try {
      const dst = await fs.open(tmp, 'wx', 0o600);
      try {
        const buf = Buffer.alloc(1024 * 1024);
        let pos = 0;
        for (;;) {
          const { bytesRead } = await src.read(buf, 0, buf.length, pos);
          if (bytesRead === 0) break;
          await dst.write(buf, 0, bytesRead, pos);
          pos += bytesRead;
        }
        await dst.sync();
      } finally { await dst.close(); }
    } finally { await src.close(); }
  } catch (err) {
    await fs.unlink(tmp).catch(() => undefined); // never leave a partial copy
    throw err;
  }
  try {
    await fs.link(tmp, finalPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') {
      await fs.unlink(tmp).catch(() => undefined);
      throw new Error('DESTINATION_EXISTS');
    }
    if (code !== 'EPERM' && code !== 'EXDEV' && code !== 'ENOTSUP') {
      await fs.unlink(tmp).catch(() => undefined);
      throw err;
    }
    // Filesystem without hardlinks (FAT/exFAT inbox): rename into place,
    // refusing if the destination appeared in the meantime. The check and
    // rename are not atomic, but this only runs where link(2) is
    // unavailable and the alternative is failing every commit.
    try { await fs.lstat(finalPath); }
    catch (statErr) {
      if ((statErr as NodeJS.ErrnoException).code !== 'ENOENT') {
        await fs.unlink(tmp).catch(() => undefined);
        throw statErr;
      }
      await fs.rename(tmp, finalPath);
      await fs.unlink(stagePath);
      return;
    }
    await fs.unlink(tmp).catch(() => undefined);
    throw new Error('DESTINATION_EXISTS');
  }
  await fs.unlink(tmp);
  await fs.unlink(stagePath);
}
