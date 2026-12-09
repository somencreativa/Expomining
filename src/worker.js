export default { async fetch(request, env) {
 const url = new URL(request.url);
 if (url.pathname === '/api/stands' && request.method === 'GET') {
  try {
   const {results} = await env.DB.prepare('SELECT stand_number, status, company_name FROM stands ORDER BY id').all();
   return Response.json({stands:results,total:results.length},{headers:{'Cache-Control':'no-store'}});
  } catch (error) { console.error(error); return Response.json({error:'No se pudo consultar el inventario'},{status:500}); }
 }
 if (url.pathname.startsWith('/api/')) return Response.json({error:'Ruta no disponible'},{status:404});
 return env.ASSETS.fetch(request);
}};
