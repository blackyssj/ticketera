-- 0119 — una orden con cobro abierto suelta el cupo cuando la pasarela
--         confirma que el cobro murió sin pagarse, no cuando pasa la hora.
--
-- Con 0117 y 0118 la reserva vivía 14 minutos desde que se abría el cobro y
-- después se soltaba sola, por reloj. El reloj no sabe si TICKETAZO se
-- enteró del pago: si la base está caída o saturada justo en ese minuto
-- (02/12, apertura de Bad Santa, 19:01–19:29), el aviso de la pasarela se
-- pierde, la reserva se vence, el que vuelve primero compra ese lugar y el
-- pago del otro se emite igual (rescate de 0101). Una entrada de más. Y no
-- queremos mandar ese pago a revisión manual: que nadie tenga que mirarlo.
--
-- La cura es dar vuelta la regla. Una orden que abrió el cobro retiene su
-- cupo hasta que alguien CONFIRME con la pasarela que el cobro murió sin
-- pagarse. Si algo se cae —nosotros, la pasarela, la red— el cupo queda
-- retenido en vez de venderse dos veces: se vende de menos un rato, nunca de
-- más.
--
-- Cuándo un cobro de 1521 está muerto (medido el 03/12 sobre 48 mil pagos QR
-- de 60 días):
--   · El último QR posible sale a los 8 min del cobro y dura 5 (piso de la
--     pasarela): muere a los 13, a los 14 con el desfase del BCP. Ningún
--     pago entró al banco después de que murió su QR (0 de 2.732).
--   · La pasarela se entera del pago en segundos (p99,9 = 5 s en 1521,
--     11 s en todos los comercios).
--   · pagow.php ya no muestra QR ni tarjeta con el cobro vencido (10 min).
-- Por eso la señal es: la pasarela contesta que NO está pagado (pendiente,
-- expirado o rechazado) y pasaron 20 minutos desde que se abrió el cobro.
-- No se espera a EXPIRADO: lo pone un cron de la pasarela cada 5 minutos
-- que no vence los rechazados ni los cobros con Mastercard, y si deja de
-- correr nadie se entera: esas órdenes retendrían la hora entera y, como la
-- fase avanza sólo por pagadas, trabarían el cambio de fase.
-- Si alguien borra la fila 1521 de config_comercio, el QR vuelve a durar 10
-- horas y esto suelta a los 20 minutos un cobro que todavía se puede pagar:
-- es el mundo de antes del 03/12, con 20 minutos en vez de 10.
--
-- El tope duro: 60 minutos. Si la pasarela no contesta, la reserva se
-- suelta por reloj como antes, pero a la hora.
--
-- Quién suelta: estado-orden (el comprador volviendo) y el barrido. Los dos
-- llaman a soltar_cobro(), que vuelve a mirar los 20 minutos acá adentro:
-- aunque una función se equivoque, la base no suelta un cobro recién
-- abierto.
--
-- Lo que cuesta (simulado con las aperturas de LÜMEN y Bad Santa): un
-- carrito abandonado después de abrir el QR retiene ~20 min en vez de 14.
-- Con H=20 son 3 órdenes que habrían rebotado al cierre de una fase. El tope
-- de 5 órdenes por IP y MESA_EN_CURSO cuentan esos minutos de más.
--
-- Lo que queda: que el BCP avise un pago más de 20 minutos tarde. Pasó una
-- vez en 48 mil (10/11, día de BCP lento: pagado a los 30 s, avisado a los
-- 44 min). Ni esto ni el tope lo cubren: el cupo ya se soltó a los 20. El
-- pago se emite igual apenas llega (aviso-pasarela y estado-orden atienden
-- también las vencidas, y el barrido las sigue mirando 3 días). Sin
-- revisión manual: una entrada de más ese día.

alter table ordenes add column if not exists cobro_abierto_at timestamptz;
comment on column ordenes.cobro_abierto_at is
  'Cuándo recibió su pago_ref, o sea cuándo se abrió el cobro en la pasarela (0119). Desde acá se cuentan los 20 minutos que tiene que tener un cobro para darlo por muerto.';

-- El trigger de 0117 sigue igual (antes de cambiar pago_ref, la primera vez,
-- con la orden pendiente); cambia lo que hace. greatest() sigue: si la
-- reserva se venció mientras se esperaba a la pasarela (hasta 40 s), es
-- mejor retener de nuevo que dejar suelto un cobro que se puede pagar.
create or replace function orden_retener_mientras_paga() returns trigger
  language plpgsql set search_path = public as $function$
begin
  new.cobro_abierto_at := now();
  new.expira_at := greatest(new.expira_at, now() + interval '60 minutes');
  return new;
end $function$;
revoke all on function orden_retener_mientras_paga() from public, anon, authenticated;

-- La única forma de soltar el cupo de una orden con cobro antes del tope.
-- Marca 'vencida' (no 'anulada'): pagos_a_confirmar sigue mirando las
-- vencidas, así que si igual entra un pago, se emite. Libera la mesa física
-- que vencer_ordenes nunca suelta cuando hay pago_ref.
create or replace function soltar_cobro(p_orden uuid) returns jsonb
  language plpgsql security definer set search_path = public as $function$
declare v_n int; v_mesas int;
begin
  update ordenes set estado = 'vencida', expira_at = least(expira_at, now())
   where id = p_orden
     and estado = 'pendiente'
     and pago_ref is not null
     and pago_ref not like 'SIM-%'
     -- Las de antes de 0119 no tienen la hora del cobro: su orden es una
     -- cota por debajo (el cobro se abre después de crear la orden).
     and coalesce(cobro_abierto_at, created_at) <= now() - interval '20 minutes';
  get diagnostics v_n = row_count;
  if v_n = 0 then
    return jsonb_build_object('ok', false, 'motivo', 'NO_CORRESPONDE');
  end if;

  update mesas set estado = 'disponible', orden_id = null, updated_at = now()
   where orden_id = p_orden and estado = 'bloqueada';
  get diagnostics v_mesas = row_count;
  return jsonb_build_object('ok', true, 'mesas_liberadas', v_mesas);
end $function$;
revoke all on function soltar_cobro(uuid) from public, anon, authenticated;
grant execute on function soltar_cobro(uuid) to service_role;

-- El barrido: ahora lo urgente es lo que ya se puede soltar (o cobrar).
--   1) pendientes con el cobro abierto hace 20 minutos o más: la pasarela
--      ya tiene la respuesta final. Primero la que llega antes al tope.
--   2) las que soltaron hace 10 minutos o menos (como en 0118): si igual
--      entró un pago, cuanto antes se emite.
-- `soltable` le dice a barrer-pagos a cuáles puede pedirles soltar_cobro sin
-- gastar una llamada en las que ya no están pendientes. Escalonado por edad
-- igual que 0110/0118: las del grupo 1 tienen menos de una hora y nunca
-- quedan afuera por eso.
drop function if exists pagos_a_confirmar(int);

create function pagos_a_confirmar(p_limite int default 20)
returns table (id uuid, pago_ref text, urgente boolean, soltable boolean)
  language sql volatile security definer set search_path = public as $$
  select c.id, c.pago_ref, c.prioridad < 1e6, c.soltable
    from (select o.id, o.pago_ref,
                 (o.estado = 'pendiente'
                  and coalesce(o.cobro_abierto_at, o.created_at) <= now() - interval '20 minutes')
                   as soltable,
                 case
                   when o.estado = 'pendiente' and o.expira_at > now()
                        and coalesce(o.cobro_abierto_at, o.created_at) <= now() - interval '20 minutes'
                     then extract(epoch from o.expira_at - now())
                   when o.expira_at <= now() and o.expira_at >= now() - interval '10 minutes'
                     then 10000 + extract(epoch from now() - o.expira_at)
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
  'Las órdenes que ya pasaron por la pasarela y siguen sin resolverse. Primero (urgente) las pendientes con el cobro abierto hace 20 min o más (la pasarela ya sabe si murió) y las que soltaron el cupo hace 10 min o menos; después 3/4 las más nuevas y el resto al azar. Escalonadas por edad: menos de 2 h cada minuto, hasta 1 día cada 5 min, hasta 3 días cada 30 min. soltable = se le puede pedir soltar_cobro si la pasarela dice que no se pagó (0119).';
