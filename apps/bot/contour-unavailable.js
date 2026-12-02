export function contourUnavailable(req,res) {
  res.statusCode=503;
  res.setHeader('Cache-Control','private, no-store');
  res.setHeader('Content-Type','application/json; charset=utf-8');
  res.end(JSON.stringify({code:'service_unavailable',error:'Сервис временно недоступен. Повторите попытку позже.'}));
}
