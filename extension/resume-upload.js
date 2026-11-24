export function resumeUploadFormat(file) {
  const format = file.name.split('.').pop().toLowerCase();
  return ['pdf', 'tex'].includes(format) && file.size > 0 && file.size <= 8 * 1024 * 1024 ? format : '';
}

export async function encodeResumeUpload(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  for (let start = 0; start < bytes.length; start += 16_384) {
    binary += String.fromCharCode(...bytes.subarray(start, start + 16_384));
  }
  return btoa(binary);
}
