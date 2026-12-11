// A TUI Session is created without an SDK session, so its new-session draft images cannot ride `session.prompt` (R14).
// The draft's images are data URLs already (the composer's `readImages`); this turns each into a named `fs.upload`
// payload so the TUI path can store it in that session's uploads folder and type the returned local path into the
// terminal. Pure and browser-free (unit-tested); the screen is never parsed (C2).
export type DraftImageFile = { name: string; data: string };

const EXTENSION: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };

/** Named base64 payloads of the image data URLs the API accepts; anything else is skipped (never sent as a broken path). */
export function draftImageFiles(images: readonly string[]): DraftImageFile[] {
  const files: DraftImageFile[] = [];
  images.forEach((url, i) => {
    const m = /^data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/=]+)$/i.exec(url);
    if (!m) return;
    const mime = m[1]!.toLowerCase();
    files.push({ name: `image-${i + 1}.${EXTENSION[mime] ?? "png"}`, data: m[2]! });
  });
  return files;
}
