// Saving files as normal browser downloads, and copying text.

export interface SaveOutcome {
  ok: boolean;
  message?: string;
}

export async function saveFile(filename: string, data: Uint8Array | Blob, mime = 'application/octet-stream'): Promise<SaveOutcome> {
  try {
    const blob = data instanceof Blob ? data : new Blob([data as BlobPart], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    return { ok: true };
  } catch (e) {
    return { ok: false, message: (e as { message?: string })?.message || 'Could not save the file.' };
  }
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // fallback when the clipboard API is not allowed
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    ta.remove();
    return ok;
  }
}
