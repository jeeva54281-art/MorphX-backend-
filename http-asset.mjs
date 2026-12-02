// Safari requests byte ranges when loading and looping MP4 backgrounds.
export function sendAsset(request, response, content, contentType, cacheControl) {
  const headers = {
    'Content-Type': contentType,
    'Content-Length': content.length,
    'Cache-Control': cacheControl
  };
  const media = contentType === 'video/mp4';
  if (media) headers['Accept-Ranges'] = 'bytes';
  const range = media && request.method === 'GET' && !request.headers['if-range'] && request.headers.range;
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    let start = 0;
    let end = content.length - 1;
    if (match && (match[1] || match[2])) {
      if (!match[1]) {
        const suffix = Number(match[2]);
        start = suffix > 0 ? Math.max(0, content.length - suffix) : content.length;
      } else {
        start = Number(match[1]);
        if (match[2]) end = Math.min(Number(match[2]), end);
      }
    }
    if (!match || (!match[1] && !match[2]) || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= content.length) {
      response.writeHead(416, { ...headers, 'Content-Length': 0, 'Content-Range': `bytes */${content.length}` });
      response.end();
      return;
    }
    headers['Content-Range'] = `bytes ${start}-${end}/${content.length}`;
    headers['Content-Length'] = end - start + 1;
    response.writeHead(206, headers);
    response.end(content.subarray(start, end + 1));
    return;
  }
  response.writeHead(200, headers);
  response.end(request.method === 'HEAD' ? undefined : content);
}
