/* aviso-pasarela — la pasarela avisa que entró un pago (03/12/2026).

   Hasta hoy TICKETAZO se enteraba de un pago de dos maneras: el comprador
   volvía a /orden/ (estado-orden) o el barrido de cada minuto lo
   encontraba. Si la persona pagaba y cerraba el celular en una apertura
   con mucha gente, el barrido podía tardar más que la reserva: el cupo se
   soltaba, otro lo compraba, y el pago se emitía igual (rescate de 0101).
   Una entrada de más. Ahora la pasarela llama acá en el momento del pago
   (notificaciones/1521.php en v2pro).

   No se le cree al aviso. No trae monto ni estado que valgan: solo dice
   "fijate ahora". Quien confirma es estado-orden, que le pregunta a la
   pasarela y compara el monto, igual que cuando vuelve el comprador. Por
   eso no lleva firma: lo peor que puede hacer un aviso falso es que
   preguntemos de más, y para eso hay que saber el id_transaccion de una
   orden, que solo tienen el comprador y la pasarela.

   Se contesta al toque y se confirma después. En el bot del QR la
   pasarela avisa ANTES de marcar el cobro pagado, y nos espera 4 s como
   mucho: la primera consulta puede ver el cobro todavía pendiente. Se
   reintenta unos segundos después, durante unos dos minutos; si tampoco,
   queda el barrido. */
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });

// service_role: estas funciones SON el guardián. La anon key no escribe nunca.
const SB  = Deno.env.get("SUPABASE_URL")!;
const KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const H = { apikey: KEY, Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" };

async function rest(ruta: string, init: RequestInit = {}) {
  const r = await fetch(`${SB}/rest/v1/${ruta}`, { ...init, headers: { ...H, ...(init.headers ?? {}) } });
  const t = await r.text();
  const j = t ? JSON.parse(t) : null;
  if (!r.ok) throw new Error(j?.message ?? j?.hint ?? t);
  return j;
}
const uno = async (ruta: string) => (await rest(ruta))?.[0] ?? null;

/* Cuándo volver a preguntar, contado desde la consulta anterior. La
   primera espera es corta porque lo normal es que el cobro ya esté pagado
   un instante después del aviso; las últimas cubren una pasarela lenta.
   En total, menos de dos minutos: tiene que terminar bien adentro del
   tope de vida de la función. */
const ESPERAS_MS = [1500, 3000, 6000, 12000, 25000, 50000];

/* Una sola confirmación por orden a la vez en esta instancia: la pasarela
   puede avisar dos veces el mismo pago (el bot y el push del BCP). */
const EN_CURSO = new Set<string>();
const dormir = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function confirmar(orden: string) {
  try {
    for (const ms of ESPERAS_MS) {
      await dormir(ms);
      const r = await fetch(`${SB}/functions/v1/estado-orden`, {
        method: "POST", headers: H, body: JSON.stringify({ orden, no_soltar: true }),
        signal: AbortSignal.timeout(20000),
      }).catch(() => null);
      const j = r ? await r.json().catch(() => null) : null;
      const estado = j?.estado ?? null;
      /* pagada: listo. revision_manual: la mira una persona. "pendiente",
         "vencida" (0119: se soltó el cupo y el pago llegó tarde) o una
         respuesta rota vuelven a preguntar: el aviso llega antes de que la
         pasarela marque el cobro pagado. */
      if (estado && estado !== "pendiente" && estado !== "vencida") {
        console.log(`aviso-pasarela: ${orden} → ${estado}`);
        return;
      }
    }
    console.log(`aviso-pasarela: ${orden} sigue pendiente después del aviso; queda para el barrido`);
  } finally {
    EN_CURSO.delete(orden);
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ ok: false, motivo: "Usá POST." }, 405);
  try {
    const b = await req.json().catch(() => ({}));
    const tx = String(b?.id_transaccion ?? "").trim();
    if (!tx || tx.length > 300) return json({ ok: false, motivo: "Falta id_transaccion." }, 400);

    const o = await uno(`ordenes?pago_ref=eq.${encodeURIComponent(tx)}&select=id,estado&limit=1`);
    if (!o) {
      console.log(`aviso-pasarela: id_transaccion sin orden (${tx.slice(0, 36)}…)`);
      return json({ ok: true, conocida: false });
    }
    if (o.estado !== "pendiente" && o.estado !== "vencida") return json({ ok: true, estado: o.estado });

    if (!EN_CURSO.has(o.id)) {
      EN_CURSO.add(o.id);
      const tarea = confirmar(o.id);
      const rt = (globalThis as any).EdgeRuntime;
      if (rt && typeof rt.waitUntil === "function") rt.waitUntil(tarea);
    }
    return json({ ok: true, estado: "confirmando" });
  } catch (err) {
    return json({ ok: false, motivo: String((err as Error).message ?? err) }, 500);
  }
});
