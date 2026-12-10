import type { IGoogleDriveClient } from '../server.js';
import type { DriveFile } from '../types.js';
import { GOOGLE_SHORTCUT } from './mime.js';

/** The file itself, or the one a shortcut points to. */
export async function resolveShortcut(client: IGoogleDriveClient, file: DriveFile): Promise<DriveFile> {
  if (file.mimeType !== GOOGLE_SHORTCUT) return file;
  const target = file.shortcutDetails?.targetId;
  if (!target) throw new Error(`"${file.name}" is a shortcut whose target Drive did not return.`);
  return client.getFile(target);
}
