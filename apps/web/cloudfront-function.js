// CloudFront Function (viewer request) · "clean URLs"
// Makes /start, /start/ and /welcome?session=… serve the folder's index.html.
// Attach to the gozy.ai distribution: CloudFront → Functions → create → paste → publish → associate (viewer request).
function handler(event) {
  var req = event.request;
  var uri = req.uri;
  if (uri.endsWith('/')) { req.uri = uri + 'index.html'; }
  else if (!uri.includes('.')) { req.uri = uri + '/index.html'; }
  return req;
}
