/* barrer-pagos — le pregunta a la pasarela por las órdenes que quedaron
   esperando, y emite las que ya se cobraron.

   Existe porque la emisión NO puede depender de que el navegador del
   comprador vuelva de la pasarela. Pasó de verdad: se cobró Bs 1, la
   pasarela mostró "operación realizada con éxito" y no redirigió. La orden
   quedó pendiente y la persona sin su entrada.

   La llama pg_cron cada minuto (migración 0041). No la llama nadie más:
   pide el mismo secreto que se le configuró al cron. */
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-barrido",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });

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
const rpc = (fn: string, args: Record<string, unknown>) =>
  rest(`rpc/${fn}`, { method: "POST", body: JSON.stringify(args) });

const PASARELA = (Deno.env.get("PASARELA") ?? "").trim().toLowerCase();
const V2PRO    = Deno.env.get("V2PRO_URL") ?? "https://pay.scrum-technology.com/api/v2pro";
/* El mismo secreto que lleva el cron. Sin esto la función queda abierta a
   cualquiera con la anon key: no emite nada que no esté pagado, pero deja
   a un desconocido disparar consultas contra el comercio a discreción. */
const CLAVE = Deno.env.get("BARRIDO_CLAVE") ?? "";

/* Las respuestas de la pasarela que dicen "no se pagó" con certeza (0119).
   Con 20 minutos desde el cobro (lo mira soltar_cobro adentro de la base)
   cualquiera de ellas alcanza para soltar el cupo: pagow.php ya no ofrece
   ni QR ni tarjeta y el último QR murió a los 14. No se espera a EXPIRADO:
   ese lo pone un cron de la pasarela que no vence los rechazados ni los
   cobros con Mastercard, y si deja de correr nadie se entera. Un estado que
   no esté acá, un error o un corte no sueltan nada. */
const NO_PAGADO = new Set(["pendiente", "expirado", "rechazado", "rechazada"]);

/* La consulta, con los nombres que la API pide de verdad: el parámetro es
   `id_transaccion` (no `codigo`) y el estado viene en datos.estado (no
   so_estado). Con los otros nombres contesta {"error":"1009"} y la orden
   se queda pendiente para siempre con la plata cobrada. */
async function consultar(pago_ref: string, signal?: AbortSignal) {
  const usuario = Deno.env.get("V2PRO_USUARIO") ?? "";
  const pass    = Deno.env.get("V2PRO_PASS") ?? "";
  const r = await fetch(`${V2PRO}/consulta_transaccion_v2.php`, {
    method: "POST",
    signal,
    headers: {
      "Content-Type": "application/json",
      ...(usuario && pass ? { "Authorization": "Basic " + btoa(`${usuario}:${pass}`) } : {}),
    },
    body: JSON.stringify({ id_comercio: Deno.env.get("V2PRO_LLAVE"), id_transaccion: pago_ref }),
  });
  const crudo = await r.text();
  const j = (() => { try { return JSON.parse(crudo); } catch { return {}; } })();
  if (String(j?.error ?? "0") !== "0") {
    console.error(`consulta rechazada (${pago_ref.slice(0, 40)}…): ${crudo.slice(0, 200)}`);
    return { pagado: false, monto: null as number | null, estado: "" };
  }
  const d = j?.datos;
  const fila = Array.isArray(d) ? (d[0] ?? {}) : (d ?? {});
  const estado = String(fila.estado ?? "").trim().toLowerCase();
  const monto = fila.monto;
  return {
    pagado: ["pagado", "aprobado", "completado", "1"].includes(estado),
    monto: monto != null && monto !== "" ? Number(monto) : null,
    estado,
  };
}

/* El correo importa más acá que en estado-orden. Si el barrido está emitiendo
   esta orden es porque el navegador del comprador nunca volvió de la pasarela
   —el caso que hizo existir esta función—, así que nadie le mostró sus
   entradas en pantalla: el correo es lo único que le queda. Un fallo suyo no
   puede tumbar una emisión ya hecha, por eso solo se registra. */
function avisarPorCorreo(orden: string) {
  return fetch(`${SB}/functions/v1/enviar-entradas`, {
    method: "POST", headers: H, body: JSON.stringify({ orden }),
  }).then(async (r) => {
    if (!r.ok) console.error(`barrido: enviar-entradas devolvió ${r.status} para ${orden}`);
  }).catch((e) => console.error(`barrido: enviar-entradas falló para ${orden}: ${e}`));
}

/* Fechas de Bowie y BurTown (espejo de Plataforma Puerta, 0103): la
   entrada emitida tiene que existir en la base de Puerta antes de que la
   persona llegue a la fila, porque allá la escanean con el escáner de
   Puerta. El cron de puerta-sync la manda al minuto; esto la manda en
   segundos. Se mira primero si quedó algo en la cola —barato— para no
   despertar a puerta-sync por las compras de los otros clientes. Un fallo
   no toca la emisión: el cron la levanta. */
function avisarPuerta(): Promise<void> {
  const clave = Deno.env.get("BARRIDO_CLAVE") ?? "";
  if (!clave) return Promise.resolve();
  return (async () => {
    const hay = await rest("puerta_envio?select=id&tipo=eq.entrada&estado=eq.pendiente&limit=1");
    if (!hay?.length) return;
    const r = await fetch(`${SB}/functions/v1/puerta-sync`, {
      method: "POST", headers: { ...H, "x-barrido": clave },
      body: JSON.stringify({ solo: "envios" }), signal: AbortSignal.timeout(15000),
    });
    if (!r.ok) console.error(`barrido: puerta-sync devolvió ${r.status}`);
  })().catch((e) => console.error(`barrido: aviso a puerta-sync falló: ${e}`));
}

/* Comparación en tiempo constante, la misma de pago-callback y liquidar:
   con `!==` la respuesta tarda distinto según cuántos caracteres del
   principio acertó quien prueba. x-barrido abre también puerta-sync (0103),
   que escribe en las dos bases. */
function igual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ ok: false, motivo: "Usá POST." }, 405);
  if (!CLAVE || !igual(req.headers.get("x-barrido") ?? "", CLAVE))
    return json({ ok: false, motivo: "No." }, 403);
  if (PASARELA !== "v2pro") return json({ ok: true, salteado: "pasarela simulada", revisadas: 0 });

  try {
    const pendientes: Array<{ id: string; pago_ref: string; urgente?: boolean; soltable?: boolean }> =
      await rpc("pagos_a_confirmar", { p_limite: 30 });
    let emitidas = 0, revision = 0, revisadas = 0, cortadas = 0, soltadas = 0;
    const correos: Promise<void>[] = [];

    /* De a CONCURRENCIA consultas a la vez (2 y no más: la pasarela ya se
       quedó sin conexiones dos veces, 01/10 y 08/10), cada una con tope, y sin largar
       consultas nuevas pasado PLAZO_MS. Antes iban de a una y sin tope: con
       v2pro lento la corrida pasaba los 20 s del pg_net, se cortaba —casi la
       mitad de los minutos— y seguía corriendo pisándose con la del minuto
       siguiente. Lo que no entró en esta corrida entra en la próxima. */
    const CONCURRENCIA = 2, TOPE_CONSULTA_MS = 5000, PLAZO_MS = 12000;
    const inicio = Date.now();
    /* Primero las urgentes (0119: con el cobro abierto hace 20 min o más,
       o recién soltadas), en el orden en que vienen: si el plazo corta la
       cola, que no las corte a ellas. Se piden 30 y no 20 porque desde 0119
       el barrido es el que suelta los carritos abandonados, uno por
       consulta; el plazo de la corrida sigue poniendo el techo real. El resto, mezclado: pagos_a_confirmar trae
       primero las nuevas y al final la muestra de las viejas, y con la
       pasarela lenta el plazo cortaba siempre esa muestra. Así lo que no
       entra se reparte. */
    const urgentes = (pendientes ?? []).filter((o) => o.urgente === true);
    const cola = (pendientes ?? []).filter((o) => o.urgente !== true);
    for (let i = cola.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [cola[i], cola[j]] = [cola[j], cola[i]];
    }
    cola.unshift(...urgentes);

    const revisar = async (o: { id: string; pago_ref: string; soltable?: boolean }) => {
      const ctl = new AbortController();
      const reloj = setTimeout(() => ctl.abort(), TOPE_CONSULTA_MS);
      let consulta: { pagado: boolean; monto: number | null; estado: string };
      try { consulta = await consultar(o.pago_ref, ctl.signal); }
      catch (e) { cortadas++; console.error(`barrido: consulta de ${o.id} sin respuesta — ${e}`); return; }
      finally { clearTimeout(reloj); }
      revisadas++;
      const { pagado, monto, estado } = consulta;
      if (!pagado) {
        /* 0119: el cupo de una orden con cobro se suelta cuando la pasarela
           confirma que no se pagó, no por reloj. soltar_cobro vuelve a mirar
           los 20 minutos adentro; un fallo queda para el minuto siguiente. */
        if (o.soltable === true && NO_PAGADO.has(estado)) {
          const s = await rpc("soltar_cobro", { p_orden: o.id })
            .catch((e) => { console.error(`barrido: soltar_cobro de ${o.id} falló — ${e}`); return null; });
          if (s?.ok) { soltadas++; console.log(`barrido: soltado ${o.id} (cobro sin pagar: ${estado})`); }
        }
        return;
      }
      /* emitir_orden compara el monto cobrado contra el total y, si no
         coincide, manda la orden a revisión manual en vez de emitir.
         Se le pasa el monto a propósito: emitir por una cifra distinta a
         la que se cobró no se deshace, porque la persona ya entró. */
      const r = await rpc("emitir_orden",
        { p_orden: o.id, p_monto_cobrado: monto, p_pago_ref: o.pago_ref });
      const res = Array.isArray(r) ? r[0] : r;
      if (res?.ok) {
        emitidas++;
        console.log(`barrido: emitida ${o.id}`);
        // Solo la emisión nueva manda correo: emitir_orden es idempotente y
        // devuelve repetida=true si la orden ya estaba emitida. Sin este
        // guarda, una orden que el barrido vuelva a mirar le manda el mismo
        // correo al comprador otra vez.
        if (res.repetida === false) correos.push(avisarPorCorreo(o.id));
      }
      else { revision++; console.error(`barrido: ${o.id} no se emitió — ${res?.motivo}`); }
    };

    // Una orden que tira (emitir_orden caído) no frena a las otras.
    await Promise.all(Array.from({ length: CONCURRENCIA }, async () => {
      while (cola.length && Date.now() - inicio < PLAZO_MS) {
        const o = cola.shift()!;
        await revisar(o).catch((e) => { revision++; console.error(`barrido: ${o.id} falló — ${e}`); });
      }
    }));

    /* Los correos no bloquean la emisión, pero sí tienen que sobrevivir al
       return: si el isolate se apaga con los fetch a medio salir, la orden
       queda emitida y el comprador sin aviso, que es el agujero que esta
       función vino a tapar. Con waitUntil siguen después de responder; sin
       él se esperan acá, que para un cron de veinte órdenes no es caro. */
    // Uno solo por corrida, no uno por orden: puerta-sync vacía la cola entera.
    if (emitidas > 0) correos.push(avisarPuerta());
    const rt = (globalThis as any).EdgeRuntime;
    if (rt && typeof rt.waitUntil === "function") rt.waitUntil(Promise.all(correos));
    else await Promise.all(correos);

    return json({ ok: true, candidatas: (pendientes ?? []).length, revisadas, cortadas,
                  emitidas, revision, soltadas, correos: correos.length });
  } catch (err) {
    console.error(`barrido falló: ${String((err as Error).message ?? err)}`);
    return json({ ok: false, motivo: String((err as Error).message ?? err) }, 500);
  }
});
