export function resumeFilePath(id, format, version) {
  const query = version ? `?version=${encodeURIComponent(version)}` : '';
  return `/api/resumes/${encodeURIComponent(id)}/${format}${query}`;
}

function draftPath(result) {
  return result.resumeId
    ? `/api/resumes/${encodeURIComponent(result.resumeId)}`
    : `/api/tailored/${encodeURIComponent(result.folderSlug)}`;
}

export function draftPdfPath(result, version) {
  const revision = Array.isArray(result.revisions) && result.revisions.find((entry) => entry.version === version);
  if (revision) {
    return revision.pdfUrl || (result.resumeId
      ? resumeFilePath(result.resumeId, 'pdf', version)
      : `${draftPath(result)}/revisions/${version}/pdf`);
  }
  return result.downloadUrl || `${draftPath(result)}/pdf`;
}

export function draftRestorePath(result, version) {
  return `${draftPath(result)}/revisions/${version}/restore`;
}
