-- 0118 — el barrido mira primero las órdenes que están por soltar el cupo.
--
-- 0117 hace que la reserva de una orden con cobro abierto viva más que su
-- QR. Eso sirve si TICKETAZO se entera del pago ANTES de que la reserva
-- termine: si no, el cupo se suelta, otro lo compra y el pago se emite
-- igual (rescate de 0101). Se entera por tres caminos: el comprador vuelve
-- (estado-orden), la pasarela avisa (aviso-pasarela, 03/12) o el barrido.
--
-- El barrido elegía 3/4 de las más nuevas y el resto al azar. En una
-- apertura entran decenas de órdenes por minuto: la que pagó y cerró el
-- celular deja de estar entre las 15 más nuevas en un par de minutos y
-- queda librada al azar justo cuando se le acaba la reserva. Ahora va
-- primero lo que se juega el cupo:
--   1) pendientes a las que les quedan 3 minutos o menos: la última
--      pregunta antes de soltar. Para entonces su QR ya está muerto
--      (muere a los 9-13 min del cobro, la reserva a los 14), así que la
--      respuesta es definitiva: si no pagó, ya no puede pagar.
--   2) las que soltaron hace 10 minutos o menos (pendientes con cobro o
--      vencidas por un pago que llegó tarde): si pagaron, cuanto antes se
--      emiten, antes se ve en el cupo.
-- Dentro de cada grupo, la más urgente primero. Lo que sobra del límite
-- sigue como antes (3/4 nuevas, 1/4 al azar entre las de 3 días).
--
-- Se conserva el escalonado por edad que corría en producción desde el
-- 18/10 (0110_barrido_escalonado, que vivía en una rama sin mergear): menos
-- de 2 horas cada minuto, hasta 1 día cada 5 minutos, hasta 3 días cada 30.
-- Cada consulta le pega a solicitudpagos en v2pro; sin el escalonado el
-- barrido vuelve a hacer 20 consultas por minuto. Las urgentes nunca quedan
-- afuera por esto: se crearon hace menos de media hora.
--
-- Devuelve `urgente` para que barrer-pagos las consulte antes de mezclar
-- el resto: con la pasarela lenta, el plazo de la corrida corta la cola, y
-- lo que no puede quedar afuera es esto. Cambia la forma del resultado,
-- así que va drop + create; la versión vieja de barrer-pagos ignora la
-- columna nueva y la nueva tolera que falte.

drop function if exists pagos_a_confirmar(int);

create function pagos_a_confirmar(p_limite int default 20)
returns table (id uuid, pago_ref text, urgente boolean)
  language sql volatile security definer set search_path = public as $$
  select c.id, c.pago_ref, c.prioridad < 1e6
    from (select o.id, o.pago_ref,
                 case
                   when o.estado = 'pendiente' and o.expira_at >= now()
                        and o.expira_at <= now() + interval '3 minutes'
                     then extract(epoch from o.expira_at - now())
                   when o.expira_at < now() and o.expira_at >= now() - interval '10 minutes'
                     then 1000 + extract(epoch from now() - o.expira_at)
                   else 1e6
                 end as prioridad,
                 row_number() over (order by o.created_at desc) as rn
            from ordenes o
           where o.pago_ref is not null
             and o.pago_ref not like 'SIM-%'          -- las simuladas no se consultan
             and o.estado in ('pendiente', 'vencida')
             and o.created_at > now() - interval '3 days'
             and (   o.created_at > now() - interval '2 hours'
                  or (o.created_at > now() - interval '1 day'
                      and extract(minute from now())::int % 5 = 0)
                  or extract(minute from now())::int % 30 = 0)) c
   order by case when c.prioridad < 1e6 then c.prioridad
                 when c.rn <= greatest(coalesce(p_limite, 20), 1) * 3 / 4
                   then 1e6 + c.rn::float8
                 else 1e9 + random() end
   limit greatest(coalesce(p_limite, 20), 1)
$$;
revoke execute on function pagos_a_confirmar(int) from anon, public, authenticated;
grant execute on function pagos_a_confirmar(int) to service_role;

comment on function pagos_a_confirmar(int) is
  'Las órdenes que ya pasaron por la pasarela y siguen sin resolverse. Primero (urgente) las pendientes a 3 min o menos de soltar el cupo y las que lo soltaron hace 10 min o menos; después 3/4 las más nuevas y el resto al azar. Escalonadas por edad: menos de 2 h cada minuto, hasta 1 día cada 5 min, hasta 3 días cada 30 min. Incluye las vencidas: que se haya vencido el hold no significa que la persona no haya pagado.';
