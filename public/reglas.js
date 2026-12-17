// Reglas de los turnos. Las usan el servidor (require) y la app del agente (script),
// así el celular puede calcular el estado del turno por su cuenta cuando no tiene conexión.
(function () {
  const MIN = 60_000;

  // h: { inicio, fin, entrada, confirmaciones: [ts], salida, cierre, reapertura } (milisegundos o null)
  // cierre: el sistema dio por terminado el turno porque el agente se alejó. reapertura: se volvió a abrir.
  function estadoTurno(h, ahora, cfg) {
    let estado, proxima = null, puedeConfirmar = false;
    if (h.salida) estado = 'finalizado';
    else if (h.cierre && h.cierre >= (h.reapertura || 0)) estado = 'cerrado_auto';
    else if (!h.entrada) {
      if (ahora < h.inicio - cfg.anticipo * MIN) estado = 'programado';
      else if (ahora <= h.inicio + cfg.gracia * MIN) estado = 'por_iniciar';
      else if (ahora <= h.fin) estado = 'ausente';
      else estado = 'no_se_presento';
    } else {
      const ultimo = Math.max(h.entrada, h.reapertura || 0, ...(h.confirmaciones || []));
      const vence = ultimo + cfg.confirmarCada * MIN;
      if (vence < h.fin) proxima = vence; // en la última hora ya no se pide confirmar, solo salida
      if (ahora > h.fin + cfg.margenSalida * MIN) estado = 'sin_salida';
      else if (proxima && ahora > proxima + cfg.gracia * MIN) estado = 'confirmacion_vencida';
      else estado = 'en_puesto';
      puedeConfirmar = estado !== 'sin_salida' && !!proxima && ahora >= proxima - cfg.ventanaConfirmar * MIN;
    }
    return { estado, proxima, puedeConfirmar };
  }

  // Para vigilar el perímetro: 'dentro', 'fuera' o null si el GPS es demasiado impreciso para saberlo.
  function lecturaPerimetro(distancia, precision, radio, cfg) {
    if ((precision || 0) > cfg.precisionMaxima) return null;
    return distancia > radio + cfg.margenFuera ? 'fuera' : 'dentro';
  }

  // Para fichar hay que estar dentro del radio, con un margen chico por la imprecisión del GPS.
  const dentroParaFichar = (distancia, precision, radio, cfg) => distancia <= radio + Math.min(precision || 0, cfg.margenGps);

  const Reglas = { estadoTurno, lecturaPerimetro, dentroParaFichar };
  if (typeof module === 'object' && module.exports) module.exports = Reglas; else globalThis.Reglas = Reglas;
})();
