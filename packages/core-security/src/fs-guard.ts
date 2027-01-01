import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

// Filename sanitisation, path canonicalisation, disguised-executable shield.
const BAD_CHARS = /[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069<>:"|?*]/g;
const WIN_RESERVED = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?$/i;
const DOC_OR_MEDIA_EXTS = new Set(['.pdf','.png','.jpg','.jpeg','.webp','.gif','.txt','.csv','.mp4','.mp3']);

export function sanitizeFileName(rawName: string): { name: string; spoofFlag: boolean } {
  const decoded = rawName.normalize('NFC');
  BAD_CHARS.lastIndex = 0;
  const hadBidiOrCtrl = BAD_CHARS.test(decoded);
  BAD_CHARS.lastIndex = 0;
  let cleaned = path.basename(decoded.replaceAll('\\', '/')).replace(BAD_CHARS, '_').trim();
  cleaned = cleaned.replace(/[. ]+$/, '');
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    cleaned = `file-${crypto.randomBytes(4).toString('hex')}`;
  }
  if (WIN_RESERVED.test(cleaned)) cleaned = `_${cleaned}`;
  if (cleaned.length > 200) {
    const ext = path.extname(cleaned).slice(0, 20);
    cleaned = cleaned.slice(0, 200 - ext.length) + ext;
  }
  const doubleExec = /\.(pdf|docx?|xlsx?|png|jpe?g|txt)\.(exe|scr|bat|cmd|msi|ps1|sh|app|apk|jar)$/i.test(cleaned);
  return { name: cleaned, spoofFlag: hadBidiOrCtrl || doubleExec };
}

export async function resolveSafeDestination(rootDir: string, relativePath: string): Promise<string> {
  if (relativePath.includes('\0')) throw new Error('PATH_TRAVERSAL_REJECTED');
  // Decode repeatedly so %252e%252e cannot smuggle a traversal past one pass.
  let decoded = relativePath;
  for (let i = 0; i < 3; i++) {
    try {
      const next = decodeURIComponent(decoded);
      if (next === decoded) break;
      decoded = next;
    } catch { throw new Error('PATH_TRAVERSAL_REJECTED'); }
  }
  const realRoot = await fs.realpath(rootDir);
  const parts = decoded.replaceAll('\\', '/').split('/').filter(Boolean);
  if (parts.length === 0 || parts.some((p) => p === '..' || p === '.')) {
    throw new Error('PATH_TRAVERSAL_REJECTED');
  }
  const sanitizedParts = parts.map((p) => sanitizeFileName(p).name);
  const candidate = path.resolve(realRoot, ...sanitizedParts);
  const rel = path.relative(realRoot, candidate);
  if (!rel || rel.startsWith('..' + path.sep) || rel === '..' || path.isAbsolute(rel)) {
    throw new Error('PATH_ESCAPE_BLOCKED');
  }
  // Reject symlinks / special files at any existing level. This is a
  // check-then-use guard; writers should still open with O_NOFOLLOW where
  // the platform allows, to close the remaining TOCTOU window.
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
  const ext = path.extname(fileName).toLowerCase();
  if (!DOC_OR_MEDIA_EXTS.has(ext) || headBytes.length < 4) return false;
  const isMz = headBytes[0] === 0x4d && headBytes[1] === 0x5a;
  const isElf = headBytes[0] === 0x7f && headBytes[1] === 0x45 && headBytes[2] === 0x4c && headBytes[3] === 0x46;
  const isMachO =
    (headBytes[0] === 0xfe && headBytes[1] === 0xed && headBytes[2] === 0xfa) ||
    (headBytes[0] === 0xcf && headBytes[1] === 0xfa && headBytes[2] === 0xed && headBytes[3] === 0xfe) ||
    (headBytes[0] === 0xca && headBytes[1] === 0xfe && headBytes[2] === 0xba && headBytes[3] === 0xbe);
  const isShebang = headBytes[0] === 0x23 && headBytes[1] === 0x21;
  return isMz || isElf || isMachO || isShebang;
}

// Note: on SSD/NVMe/flash, unlink does not guarantee physical erasure
// (wear-levelling). Rely on E2EE + 0600 staging perms, not overwrite claims.
export async function commitStagedFile(stagePath: string, finalPath: string): Promise<void> {
  await fs.chmod(stagePath, 0o600);
  await fs.mkdir(path.dirname(finalPath), { recursive: true, mode: 0o700 });
  try {
    await fs.rename(stagePath, finalPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
    // Cross-device: copy to a temp name in the target dir, then rename, so
    // readers never see a partial file under the final name.
    const tmp = `${finalPath}.part-${crypto.randomBytes(4).toString('hex')}`;
    await fs.copyFile(stagePath, tmp);
    await fs.chmod(tmp, 0o600);
    await fs.rename(tmp, finalPath);
    await fs.unlink(stagePath);
  }
}
