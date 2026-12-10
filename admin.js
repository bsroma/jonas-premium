import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  SUPABASE_URL,
  SUPABASE_PUBLISHABLE_KEY,
  WHATSAPP_NUMBER
} from "./config.js";

const $ = (selector) => document.querySelector(selector);

const esc = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#039;"
  })[char]);

const digits = (value) => String(value ?? "").replace(/\D/g, "");

const money = (value, currency = "EUR") =>
  new Intl.NumberFormat("es-ES", {
    style: "currency",
    currency
  }).format(Number(value || 0));

const loginPanel = $("#login-panel");
const dashboard = $("#dashboard");
const loginMessage = $("#login-msg");

let sb = null;
let reservations = [];
let quotes = [];

let reservationsChannel = null;
let realtimeReloadTimer = null;
let loadAllPromise = null;
let initializationPromise = null;

const ONESIGNAL_APP_ID = "b3e5eff5-19cf-40d7-b54a-a561253a2941";

let oneSignalInitialized = false;

// MFA - GOOGLE AUTHENTICATOR
let mfaFactorId = null;
let mfaChallengeId = null;
let mfaMode = null;

const ready = Boolean(
  SUPABASE_URL &&
  SUPABASE_PUBLISHABLE_KEY &&
  SUPABASE_URL.startsWith("https://")
);

if (ready) {
  sb = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY );
} else {
  showMessage(
    loginMessage,
    "Configuración de Supabase no disponible.",
    true
  );
}

// GENERAL MESSAGES
function showMessage(element, message, isError = false) {
  if (!element) return;

  element.textContent = message;
  element.style.color = isError ? "#c62828" : "";
}

// ONESIGNAL
function initializeOneSignalForAdmin(userId) {
  return new Promise((resolve, reject) => {
    window.OneSignalDeferred = window.OneSignalDeferred || [];

    window.OneSignalDeferred.push(async (OneSignal) => {
      try {
        if (!oneSignalInitialized) {
          await OneSignal.init({
            appId: ONESIGNAL_APP_ID,
            serviceWorkerPath: "/jonas-premium/OneSignalSDKWorker.js",
            serviceWorkerParam: {
              scope: "/jonas-premium/"
            }
          });

          oneSignalInitialized = true;
        }

        await OneSignal.login(userId);

        resolve(OneSignal);
      } catch (error) {
        reject(error);
      }
    });
  });
}

async function setupAdminNotifications(userId) {
  try {
    const OneSignal = await initializeOneSignalForAdmin(userId);

    if (!OneSignal.User.PushSubscription.optedIn) {
      await OneSignal.Slidedown.promptPush();
    }
  } catch (error) {
    console.error(
      "No se pudieron inicializar las notificaciones:",
      error
    );
  }
}

async function logoutOneSignal() {
  if (!oneSignalInitialized) return;

  try {
    await new Promise((resolve, reject) => {
      window.OneSignalDeferred = window.OneSignalDeferred || [];

      window.OneSignalDeferred.push(async (OneSignal) => {
        try {
          await OneSignal.logout();
          resolve();
        } catch (error) {
          reject(error);
        }
      });
    });
  } catch (error) {
    console.warn(
      "No se pudo cerrar la sesión de OneSignal:",
      error
    );
  }
}

// DASHBOARD STATISTICS
function updateStats() {
  const total = reservations.length;

  const pending = reservations.filter(
    (reservation) => reservation.status === "pending"
  ).length;

  const confirmed = reservations.filter(
    (reservation) => reservation.status === "confirmed"
  ).length;

  const totalQuotes = quotes.length;

  const totalElement = $("#stat-total");
  const pendingElement = $("#stat-pending");
  const confirmedElement = $("#stat-confirmed");
  const quotesElement = $("#stat-quotes");

  if (totalElement) totalElement.textContent = total;
  if (pendingElement) pendingElement.textContent = pending;
  if (confirmedElement) confirmedElement.textContent = confirmed;
  if (quotesElement) quotesElement.textContent = totalQuotes;
}

// NAVIGATION
function showTab(name) {
  document.querySelectorAll(".tab-panel").forEach((panel) => {
    panel.classList.toggle("hidden", panel.id !== `tab-${name}`);
  });

  document.querySelectorAll("[data-tab]").forEach((button) => {
    button.classList.toggle(
      "active",
      button.dataset.tab === name
    );
  });
}

document.querySelectorAll("[data-tab]").forEach((button) => {
  button.addEventListener("click", () => {
    showTab(button.dataset.tab);
  });
});


// MFA - MOSTRAR PANTALLA DE VERIFICACIÓN
async function showMfaPanel(session) {
  const mfaPanel = $("#mfa-panel");
  const title = $("#mfa-title");
  const description = $("#mfa-description");
  const qrContainer = $("#mfa-enrollment");
  const qrImage = $("#mfa-qr");
  const secretElement = $("#mfa-secret");
  const codeInput = $("#mfa-code");

  if (!session || !mfaPanel) {
    throw new Error("No se encontró la pantalla de verificación MFA.");
  }

  loginPanel?.classList.add("hidden");
  dashboard?.classList.add("hidden");
  mfaPanel.classList.remove("hidden");

  if (qrContainer) qrContainer.classList.add("hidden");
  if (qrImage) qrImage.removeAttribute("src");
  if (secretElement) secretElement.textContent = "";
  if (codeInput) codeInput.value = "";

  showMessage($("#mfa-msg"), "Preparando autenticación segura...");

  const { data, error } = await sb.auth.mfa.listFactors();

  if (error) throw error;

  const verifiedFactors = (data.totp || []).filter(
    (factor) => factor.status === "verified"
  );

  if (verifiedFactors.length) {
    // Ya existe un autenticador registrado.
    const factor = verifiedFactors[0];

    mfaFactorId = factor.id;
    mfaMode = "verify";

    if (title) title.textContent = "Verificación de seguridad";
    if (description) {
      description.textContent =
        "Introduce el código de seis dígitos de Google Authenticator.";
    }

    const { data: challenge, error: challengeError } =
      await sb.auth.mfa.challenge({
        factorId: mfaFactorId
      });

    if (challengeError) throw challengeError;

    mfaChallengeId = challenge.id;

    showMessage($("#mfa-msg"), "Introduce el código de tu aplicación.");
    codeInput?.focus();

    return;
  }

  // Eliminar factores anteriores que quedaron sin verificar.
  const unverifiedFactors = (data.totp || []).filter(
  (factor) => factor.status !== "verified"
);

if (unverifiedFactors.length > 0) {
  const factor = unverifiedFactors[0];

  mfaFactorId = factor.id;
  mfaChallengeId = null;
  mfaMode = "enroll";

  const { data: challenge, error: challengeError } =
    await sb.auth.mfa.challenge({
      factorId: mfaFactorId
    });

  if (challengeError) throw challengeError;

  mfaChallengeId = challenge.id;

  if (title) title.textContent = "Configura Google Authenticator";

  if (description) {
    description.textContent =
      "Utiliza la configuración pendiente de Google Authenticator e introduce el código de seis cifras.";
  }

  showMessage(
    $("#mfa-msg"),
    "Hay una configuración pendiente. Vamos a verificarla."
  );

  codeInput?.focus();
  return;
}

  // No existe un autenticador verificado: iniciar inscripción.
  const { data: enrollment, error: enrollmentError } =
    await sb.auth.mfa.enroll({
      factorType: "totp",
      friendlyName: "JHONAS PREMIUM Admin"
    });

  if (enrollmentError) throw enrollmentError;

  mfaFactorId = enrollment.id;
  mfaChallengeId = null;
  mfaMode = "enroll";

  if (title) title.textContent = "Configura Google Authenticator";

  if (description) {
    description.textContent =
      "Escanea el código QR con Google Authenticator y después introduce el código de seis dígitos.";
  }

  if (qrImage && enrollment.totp?.qr_code) {
    const qr = enrollment.totp.qr_code;

    qrImage.src = qr.startsWith("data:")
      ? qr
      : `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(qr)}`;
  }

  if (secretElement) {
    secretElement.textContent = enrollment.totp?.secret || "";
  }

  qrContainer?.classList.remove("hidden");

  showMessage(
    $("#mfa-msg"),
    "Escanea el QR y escribe el código que aparece en tu aplicación."
  );

  codeInput?.focus();
}

// MFA - VALIDAR CÓDIGO
$("#mfa-form")?.addEventListener("submit", async (event) => {
  event.preventDefault();

  if (!sb || !mfaFactorId || !mfaMode) return;

  const codeInput = $("#mfa-code");
  const submitButton = $("#mfa-submit");
  const code = codeInput?.value.trim() || "";

  if (!/^\d{6}$/.test(code)) {
    showMessage(
      $("#mfa-msg"),
      "Introduce un código válido de seis dígitos.",
      true
    );
    return;
  }

  if (submitButton) submitButton.disabled = true;

  showMessage($("#mfa-msg"), "Verificando código...");

  try {
    // En el primer registro, generar el desafío ahora.
    if (mfaMode === "enroll" && !mfaChallengeId) {
      const { data: challenge, error: challengeError } =
        await sb.auth.mfa.challenge({
          factorId: mfaFactorId
        });

      if (challengeError) throw challengeError;

      mfaChallengeId = challenge.id;
    }

    const { error: verifyError } = await sb.auth.mfa.verify({
      factorId: mfaFactorId,
      challengeId: mfaChallengeId,
      code
    });

    if (verifyError) throw verifyError;

    // Limpiar datos temporales del registro.
    mfaFactorId = null;
    mfaChallengeId = null;
    mfaMode = null;

    const qrImage = $("#mfa-qr");
    const secretElement = $("#mfa-secret");

    if (qrImage) qrImage.removeAttribute("src");
    if (secretElement) secretElement.textContent = "";

    await initialize();

  } catch (error) {
    console.error("Error en la verificación MFA:", error);

    showMessage(
      $("#mfa-msg"),
      "No se pudo verificar el código. Comprueba que sea el actual e inténtalo de nuevo. " +
      (error.message || ""),
      true
    );

    if (mfaMode === "verify") {
      // Renovar el desafío para el siguiente intento.
      try {
        const { data: challenge, error: challengeError } =
          await sb.auth.mfa.challenge({
            factorId: mfaFactorId
          });

        if (challengeError) throw challengeError;

        mfaChallengeId = challenge.id;
      } catch (challengeError) {
        console.error("No se pudo renovar el desafío MFA:", challengeError);
      }
    }

  } finally {
    if (submitButton) submitButton.disabled = false;
  }
});

// LOGIN
$("#login-form")?.addEventListener("submit", async (event) => {
  event.preventDefault();

  if (!sb) return;

  const email = $("#login-email")?.value.trim();
  const password = $("#login-password")?.value;

  if (!email || !password) {
    showMessage(
      loginMessage,
      "Introduce tu correo electrónico y contraseña.",
      true
    );
    return;
  }

  const submitButton = event.currentTarget.querySelector(
    'button[type="submit"]'
  );

  if (submitButton) submitButton.disabled = true;

  showMessage(loginMessage, "Iniciando sesión...");

  try {
    const { error } = await sb.auth.signInWithPassword({
      email,
      password
    });

    if (error) throw error;

    await initialize();
  } catch (error) {
    showMessage(
      loginMessage,
      "No se pudo iniciar sesión: " + error.message,
      true
    );
  } finally {
    if (submitButton) submitButton.disabled = false;
  }
});

// LOGOUT
$("#logout")?.addEventListener("click", async () => {
  if (!sb) return;

  const button = $("#logout");

  if (button) button.disabled = true;

  await logoutOneSignal();
  await stopReservationsRealtime();

  const { error } = await sb.auth.signOut();

  if (error) {
    showMessage(
      $("#admin-msg"),
      "No se pudo cerrar la sesión: " + error.message,
      true
    );

    if (button) button.disabled = false;
    return;
  }

  location.reload();
});

// MANUAL REFRESH
$("#refresh-all")?.addEventListener("click", async () => {
  await loadAll();
});

// FILTER
$("#filter")?.addEventListener("change", () => {
  renderReservations();
});

// ADMIN INITIALIZATION

// ADMIN INITIALIZATION
async function initialize() {
  if (!sb) return;

  if (initializationPromise) {
    return initializationPromise;
  }

  initializationPromise = (async () => {
    try {
      const {
        data: { session },
        error: sessionError
      } = await sb.auth.getSession();

      if (sessionError) throw sessionError;

      if (!session) {
        loginPanel?.classList.remove("hidden");
        $("#mfa-panel")?.classList.add("hidden");
        dashboard?.classList.add("hidden");
        return;
      }

      // Comprobar que la cuenta tiene un segundo factor verificado.
      const { data: factorData, error: factorError } =
        await sb.auth.mfa.listFactors();

      if (factorError) throw factorError;

      const verifiedFactors = (factorData.totp || []).filter(
        (factor) => factor.status === "verified"
      );

      // Si no hay autenticador registrado, solicitar su configuración.
      if (!verifiedFactors.length) {
        await showMfaPanel(session);
        return;
      }

      // Comprobar el nivel de autenticación de la sesión.
      const { data: assurance, error: assuranceError } =
        await sb.auth.mfa.getAuthenticatorAssuranceLevel();

      if (assuranceError) throw assuranceError;

      // No permitir entrar al panel sin autenticación AAL2.
      if (assurance.currentLevel !== "aal2") {
        await showMfaPanel(session);
        return;
      }

      // Verificar que la cuenta pertenece a un administrador.
      const { data: admin, error: adminError } = await sb
        .from("admin_users")
        .select("user_id")
        .eq("user_id", session.user.id)
        .maybeSingle();

      if (adminError) throw adminError;

      if (!admin) {
        showMessage(
          loginMessage,
          "Esta cuenta no tiene permisos de administrador.",
          true
        );

        await logoutOneSignal();
        await sb.auth.signOut();

        loginPanel?.classList.remove("hidden");
        $("#mfa-panel")?.classList.add("hidden");
        dashboard?.classList.add("hidden");

        return;
      }

      // Acceso autorizado: mostrar el panel.
      loginPanel?.classList.add("hidden");
      $("#mfa-panel")?.classList.add("hidden");
      dashboard?.classList.remove("hidden");

      await loadAll();
      await startReservationsRealtime();

      void setupAdminNotifications(session.user.id);

    } catch (error) {
      console.error("Error al inicializar el panel:", error);

      showMessage(
        $("#mfa-panel")?.classList.contains("hidden")
          ? loginMessage
          : $("#mfa-msg"),
        "No se pudo inicializar el panel: " + error.message,
        true
      );
    }
  })();

  try {
    await initializationPromise;
  } finally {
    initializationPromise = null;
  }
}

// LOAD ALL DATA
async function loadAll() {
  if (!sb) return;

  if (loadAllPromise) {
    return loadAllPromise;
  }

  loadAllPromise = (async () => {
    showMessage($("#admin-msg"), "Actualizando información...");

    try {
      const results = await Promise.all([
        loadReservations(),
        loadQuotes()
      ]);

      const hasErrors = results.some((result) => result === false);

      renderReservations();
      updateStats();

      if (hasErrors) {
        showMessage(
          $("#admin-msg"),
          "Algunos datos no pudieron actualizarse. Comprueba la conexión o vuelve a intentarlo.",
          true
        );
      } else {
        showMessage(
          $("#admin-msg"),
          "Información actualizada correctamente."
        );
      }

    } catch (error) {
      console.error("Error al cargar el panel:", error);

      showMessage(
        $("#admin-msg"),
        "No se pudo actualizar toda la información.",
        true
      );
    }
  })();

  try {
    await loadAllPromise;
  } finally {
    loadAllPromise = null;
  }
}

// REALTIME RELOAD
function scheduleRealtimeReload(message) {
  if (realtimeReloadTimer) {
    clearTimeout(realtimeReloadTimer);
  }

  realtimeReloadTimer = setTimeout(async () => {
    realtimeReloadTimer = null;

    try {
      await loadAll();

      showMessage($("#admin-msg"), message);
    } catch (error) {
      console.error(
        "Error al actualizar los datos en tiempo real:",
        error
      );

      showMessage(
        $("#admin-msg"),
        "Se recibió un cambio, pero no se pudo actualizar el panel. Puedes usar Actualizar.",
        true
      );
    }
  }, 500);
}

// SUPABASE REALTIME
async function startReservationsRealtime() {
  if (!sb) return;

  if (reservationsChannel) {
    await sb.removeChannel(reservationsChannel);
    reservationsChannel = null;
  }

  reservationsChannel = sb
    .channel("admin-realtime-reservations-quotes")

    .on(
      "postgres_changes",
      {
        event: "INSERT",
        schema: "public",
        table: "reservations"
      },
      () => {
        scheduleRealtimeReload(
          "Nueva solicitud recibida. Lista actualizada automáticamente."
        );
      }
    )

    .on(
      "postgres_changes",
      {
        event: "UPDATE",
        schema: "public",
        table: "reservations"
      },
      () => {
        scheduleRealtimeReload(
          "Una reserva ha cambiado. Panel actualizado automáticamente."
        );
      }
    )

    .on(
      "postgres_changes",
      {
        event: "INSERT",
        schema: "public",
        table: "quotes"
      },
      () => {
        scheduleRealtimeReload(
          "Nuevo presupuesto recibido. Panel actualizado automáticamente."
        );
      }
    )

    .on(
      "postgres_changes",
      {
        event: "UPDATE",
        schema: "public",
        table: "quotes"
      },
      () => {
        scheduleRealtimeReload(
          "Un presupuesto ha cambiado. Panel actualizado automáticamente."
        );
      }
    )

    .subscribe((status) => {
      if (status === "SUBSCRIBED") {
        showMessage(
          $("#admin-msg"),
          "Actualización automática de reservas y presupuestos activada."
        );
      }

      if (
        status === "CHANNEL_ERROR" ||
        status === "TIMED_OUT"
      ) {
        showMessage(
          $("#admin-msg"),
          "No se pudo activar la actualización automática. Puedes seguir usando Actualizar.",
          true
        );

        console.error(
          "Estado de Supabase Realtime:",
          status
        );
      }
    });
}

async function stopReservationsRealtime() {
  if (realtimeReloadTimer) {
    clearTimeout(realtimeReloadTimer);
    realtimeReloadTimer = null;
  }

  if (sb && reservationsChannel) {
    await sb.removeChannel(reservationsChannel);
    reservationsChannel = null;
  }
}

// RESERVATIONS
async function loadReservations() {
  const { data, error } = await sb
    .from("reservations")
    .select("*")
    .order("created_at", { ascending: false });

  if (error) {
    console.error("Error al cargar reservas:", error);
    return false;
  }

  reservations = data || [];

  return true;
}

// QUOTE MANAGEMENT
function isReservationManaged(reservation) {
  const isCompleted = reservation.status === "completed";

  const hasSavedQuote = quotes.some(
    (quote) =>
      String(quote.reservation_id) === String(reservation.id)
  );

  return isCompleted || hasSavedQuote;
}

// RENDER RESERVATIONS
function renderReservations() {
  const container = $("#reservations");

  if (!container) return;

  const previousOpenStates = new Map(
    [
      ...container.querySelectorAll(
        "details[data-reservation-card]"
      )
    ].map((card) => [
      String(card.dataset.reservationCard),
      card.open
    ])
  );

  const filter = $("#filter")?.value || "all";

  const filtered = reservations.filter((reservation) => {
    return (
      filter === "all" ||
      reservation.status === filter
    );
  });

  if (!filtered.length) {
    container.innerHTML =
      '<div class="empty">No hay solicitudes para mostrar.</div>';
    return;
  }

  container.innerHTML = filtered.map((reservation) => {
    const id = esc(reservation.id);

    const phone =
      digits(reservation.phone) ||
      digits(WHATSAPP_NUMBER);

    const managed = isReservationManaged(reservation);

    const shouldBeOpen = managed
      ? false
      : previousOpenStates.has(String(reservation.id))
        ? previousOpenStates.get(String(reservation.id))
        : true;

    const reservationLanguage = [
      "es",
      "en",
      "fr"
    ].includes(reservation.language)
      ? reservation.language
      : "es";

    const whatsappMessages = {
      es: `Hola ${reservation.customer_name || ""}, hemos recibido tu solicitud de servicio con JHONAS PREMIUM. En breve nos pondremos en contacto contigo.`,
      en: `Hello ${reservation.customer_name || ""}, we have received your service request with JHONAS PREMIUM. We will be in touch with you shortly.`,
      fr: `Bonjour ${reservation.customer_name || ""}, nous avons bien reçu votre demande de service auprès de JHONAS PREMIUM. Nous vous contacterons prochainement.`
    };

    const whatsappMessage = encodeURIComponent(
      whatsappMessages[reservationLanguage]
    );

    const whatsappUrl = phone
      ? `https://wa.me/${phone}?text=${whatsappMessage}`
      : "";

    const statusLabels = {
      pending: "Pendiente",
      confirmed: "Confirmada",
      completed: "Completada",
      cancelled: "Cancelada"
    };

    return `
      <details
        class="reservation"
        data-reservation-card="${id}"
        ${shouldBeOpen ? "open" : ""}
      >
        <summary style="display:block;list-style:none;cursor:pointer;">
          <div class="reservation-header">
            <div>
              <span class="reservation-label">SOLICITUD DE SERVICIO</span>
              <h3>${esc(reservation.customer_name || "Cliente")}</h3>

              <p style="margin:5px 0 0;font-size:0.9em;">
                ${esc(reservation.origin || "No indicado")}
                →
                ${esc(reservation.destination || "No indicado")}
              </p>

              <small style="display:block;margin-top:5px;opacity:0.75;">
                ${managed
                  ? "Solicitud gestionada · Pulsa para consultar"
                  : "Pulsa para ver los detalles"}
              </small>
            </div>

            <span class="status-pill status-${esc(reservation.status || "pending")}">
              ${esc(
                statusLabels[reservation.status] ||
                reservation.status ||
                "Pendiente"
              )}
            </span>
          </div>
        </summary>

        <div class="reservation-route">
          <div class="route-point">
            <span class="route-dot origin-dot"></span>
            <div>
              <small>ORIGEN</small>
              <strong>${esc(reservation.origin || "No indicado")}</strong>
            </div>
          </div>

          <div class="route-line"></div>

          <div class="route-point">
            <span class="route-dot destination-dot"></span>
            <div>
              <small>DESTINO</small>
              <strong>${esc(reservation.destination || "No indicado")}</strong>
            </div>
          </div>
        </div>

        <div class="reservation-details">
          <div class="detail-item">
            <small>FECHA</small>
            <strong>${esc(reservation.travel_date || "No indicada")}</strong>
          </div>

          <div class="detail-item">
            <small>HORA</small>
            <strong>${esc(reservation.travel_time || "No indicada")}</strong>
          </div>

          <div class="detail-item">
            <small>PASAJEROS</small>
            <strong>${esc(reservation.passengers ?? "No indicado")}</strong>
          </div>

          <div class="detail-item">
            <small>TELÉFONO</small>
            <strong>${esc(reservation.phone || "No indicado")}</strong>
          </div>

          <div class="detail-item detail-email">
            <small>CORREO ELECTRÓNICO</small>
            <strong>${esc(reservation.email || "No indicado")}</strong>
          </div>
        </div>

        ${reservation.notes ? `
          <div class="reservation-notes">
            <strong>Observaciones</strong>
            <p>${esc(reservation.notes)}</p>
          </div>
        ` : ""}

        <div class="reservation-actions">
          <label>
            Estado de la solicitud

            <select data-status="${id}">
              <option value="pending" ${reservation.status === "pending" ? "selected" : ""}>Pendiente</option>
              <option value="confirmed" ${reservation.status === "confirmed" ? "selected" : ""}>Confirmada</option>
              <option value="completed" ${reservation.status === "completed" ? "selected" : ""}>Completada</option>
              <option value="cancelled" ${reservation.status === "cancelled" ? "selected" : ""}>Cancelada</option>
            </select>
          </label>

          ${whatsappUrl
            ? `<a class="smallbtn" href="${esc(whatsappUrl)}" target="_blank" rel="noopener noreferrer">WhatsApp</a>`
            : ""}
        </div>

        <div class="quote-form">
          <h4>Preparar presupuesto</h4>

          <form data-manual-quote="${id}">
            <label>
              Precio (€)
              <input
                type="number"
                name="total"
                min="0.01"
                step="0.01"
                required
                placeholder="Ej. 85.00"
              >
            </label>

            <label>
              Válido hasta
              <input type="date" name="valid_until">
            </label>

            <label>
              Condiciones o detalles
              <textarea
                name="conditions"
                rows="2"
                placeholder="Detalles adicionales del presupuesto"
              ></textarea>
            </label>

            <button type="submit">Guardar y preparar presupuesto</button>

            <p
              class="notice quote-message"
              data-quote-msg="${id}"
              role="status"
            ></p>
          </form>
        </div>
      </details>
    `;
  }).join("");

  // CHANGE RESERVATION STATUS
  container.querySelectorAll("[data-status]").forEach((select) => {
    select.addEventListener("change", async () => {
      const id = select.dataset.status;
      const newStatus = select.value;

      select.disabled = true;

      try {
        const { error } = await sb
          .from("reservations")
          .update({ status: newStatus })
          .eq("id", id);

        if (error) throw error;

        await loadAll();

        showMessage(
          $("#admin-msg"),
          "Estado de la reserva actualizado."
        );

      } catch (error) {
        showMessage(
          $("#admin-msg"),
          "No se pudo actualizar el estado: " + error.message,
          true
        );

        await loadAll();
      } finally {
        select.disabled = false;
      }
    });
  });

  // MANUAL QUOTES
  container.querySelectorAll("[data-manual-quote]").forEach((form) => {
    form.addEventListener("submit", handleManualQuote);
  });
}

// MANUAL QUOTE CREATION
async function handleManualQuote(event) {
  event.preventDefault();

  const form = event.currentTarget;
  const reservationId = form.dataset.manualQuote;

  const reservation = reservations.find(
    (item) =>
      String(item.id) === String(reservationId)
  );

  const messageElement = form.querySelector("[data-quote-msg]");
  const submitButton = form.querySelector('button[type="submit"]');

  if (!reservation) {
    showMessage(
      messageElement,
      "No se encontró la reserva.",
      true
    );
    return;
  }

  const total = Number(form.elements.total.value);

  if (!Number.isFinite(total) || total <= 0) {
    showMessage(
      messageElement,
      "Introduce un precio válido.",
      true
    );
    return;
  }

  const validUntilValue = form.elements.valid_until.value;
  let validUntil = null;

  if (validUntilValue) {
    const date = new Date(`${validUntilValue}T23:59:59`);

    if (Number.isNaN(date.getTime())) {
      showMessage(
        messageElement,
        "La fecha de validez no es correcta.",
        true
      );
      return;
    }

    validUntil = date.toISOString();
  }

  const conditions = form.elements.conditions.value.trim();

  const payload = {
    reservation_id: reservation.id,
    status: "prepared",
    pricing_type: "custom",
    currency: "EUR",
    subtotal: total,
    extras_total: 0,
    total,
    distance_km: null,
    duration_minutes: null,
    pricing_snapshot: {
      method: "manual_admin_quote",
      currency: "EUR",
      total,
      created_at: new Date().toISOString(),
      reservation: {
        origin: reservation.origin,
        destination: reservation.destination
      }
    },
    conditions: conditions || null,
    valid_until: validUntil,
    updated_at: new Date().toISOString()
  };

  if (submitButton) submitButton.disabled = true;

  showMessage(
    messageElement,
    "Guardando presupuesto..."
  );

  try {
    const { error } = await sb
      .from("quotes")
      .insert(payload);

    if (error) throw error;

    form.reset();

    await loadAll();

    showMessage(
      $("#admin-msg"),
      "Presupuesto guardado correctamente. Puedes consultarlo en la pestaña Presupuestos."
    );

  } catch (error) {
    showMessage(
      messageElement,
      "No se pudo guardar: " + error.message,
      true
    );
  } finally {
    if (submitButton) submitButton.disabled = false;
  }
}

// QUOTE HISTORY
async function loadQuotes() {
  const container = $("#quotes-list");

  if (!container) return true;

  const { data, error } = await sb
    .from("quotes")
    .select("*")
    .order("created_at", { ascending: false });

  if (error) {
    quotes = [];

    container.innerHTML =
      `<div class="empty">Error al cargar presupuestos: ${esc(error.message)}</div>`;

    updateStats();

    return false;
  }

  quotes = data || [];

  const reservationIds = [
    ...new Set(
      quotes
        .map((quote) => quote.reservation_id)
        .filter(Boolean)
    )
  ];

  let relatedReservations = [];

  if (reservationIds.length) {
    const result = await sb
      .from("reservations")
      .select("id,customer_name,origin,destination,travel_date,travel_time,phone,email")
      .in("id", reservationIds);

    if (result.error) {
      container.innerHTML =
        `<div class="empty">Error al cargar los datos de las reservas: ${esc(result.error.message)}</div>`;

      return false;
    }

    relatedReservations = result.data || [];
  }

  const reservationMap = new Map(
    relatedReservations.map((reservation) => [
      String(reservation.id),
      reservation
    ])
  );

  const quoteIds = quotes.map((quote) => quote.id);

  let messages = [];

  if (quoteIds.length) {
    const result = await sb
      .from("quote_messages")
      .select("*")
      .in("quote_id", quoteIds)
      .order("created_at", { ascending: false });

    if (result.error) {
      container.innerHTML =
        `<div class="empty">Error al cargar el historial de mensajes: ${esc(result.error.message)}</div>`;

      return false;
    }

    messages = result.data || [];
  }

  if (!quotes.length) {
    container.innerHTML =
      '<div class="empty">Todavía no hay presupuestos preparados.</div>';

    updateStats();

    return true;
  }

  container.innerHTML = quotes.map((quote) => {
    const reservation =
      reservationMap.get(String(quote.reservation_id)) || {};

    const quoteId = esc(quote.id);

    const quoteMessages = messages.filter(
      (message) =>
        String(message.quote_id) === String(quote.id)
    );

    return `
      <article class="data-card quote-card">

        <div class="quote-card-header">
          <div>
            <span class="reservation-label">PRESUPUESTO DE SERVICIO</span>
            <h3>${esc(reservation.customer_name || "Cliente")}</h3>
          </div>

          <span class="quote-price">
            ${esc(money(quote.total, quote.currency || "EUR"))}
          </span>
        </div>

        <div class="quote-route">
          <strong>${esc(reservation.origin || "—")}</strong>
          <span>→</span>
          <strong>${esc(reservation.destination || "—")}</strong>
        </div>

        <div class="reservation-details quote-details">

          <div class="detail-item">
            <small>FECHA DEL SERVICIO</small>
            <strong>${esc(reservation.travel_date || "—")}</strong>
          </div>

          <div class="detail-item">
            <small>HORA</small>
            <strong>${esc(reservation.travel_time || "—")}</strong>
          </div>

          <div class="detail-item">
            <small>FECHA DE CREACIÓN</small>
            <strong>${esc(
              quote.created_at
                ? new Date(quote.created_at).toLocaleString("es-ES")
                : "—"
            )}</strong>
          </div>

          <div class="detail-item">
            <small>VÁLIDO HASTA</small>
            <strong>${esc(
              quote.valid_until
                ? new Date(quote.valid_until).toLocaleDateString("es-ES")
                : "Sin fecha límite"
            )}</strong>
          </div>

        </div>

        ${quote.conditions ? `
          <div class="reservation-notes">
            <strong>Condiciones del presupuesto</strong>
            <p>${esc(quote.conditions)}</p>
          </div>
        ` : ""}

        <div class="quote-status-section">
          <label>
            Estado del presupuesto

            <select data-quote-status="${quoteId}">
              <option value="prepared" ${quote.status === "prepared" ? "selected" : ""}>Preparado</option>
              <option value="sent" ${quote.status === "sent" ? "selected" : ""}>Enviado</option>
              <option value="accepted" ${quote.status === "accepted" ? "selected" : ""}>Aceptado</option>
              <option value="rejected" ${quote.status === "rejected" ? "selected" : ""}>Rechazado</option>
              <option value="expired" ${quote.status === "expired" ? "selected" : ""}>Caducado</option>
            </select>
          </label>
        </div>

        <div class="quote-actions">
          <button
            type="button"
            class="smallbtn"
            data-whatsapp-quote="${quoteId}"
          >
            Preparar WhatsApp
          </button>

          <button
            type="button"
            class="smallbtn"
            data-email-quote="${quoteId}"
            ${reservation.email ? "" : "disabled"}
          >
            Preparar correo
          </button>
        </div>

        <div class="quote-message quote-history">
          <strong>Historial de mensajes</strong>

          ${
            quoteMessages.length
              ? quoteMessages.map((message) => `
                <p>
                  ${esc(
                    message.channel === "whatsapp"
                      ? "WhatsApp"
                      : "Correo"
                  )}
                  · ${esc(message.status || "—")}
                  · ${esc(
                    message.created_at
                      ? new Date(message.created_at).toLocaleString("es-ES")
                      : "—"
                  )}
                </p>
              `).join("")
              : "<p>Sin mensajes preparados.</p>"
          }

          <p class="notice">
            El historial registra la preparación y apertura del mensaje, no confirma que se haya enviado.
          </p>
        </div>

      </article>
    `;
  }).join("");

  updateStats();

  // CHANGE QUOTE STATUS
  container.querySelectorAll("[data-quote-status]").forEach((select) => {
    select.addEventListener("change", async () => {
      const id = select.dataset.quoteStatus;
      const newStatus = select.value;

      select.disabled = true;

      try {
        // Guardar primero el estado del presupuesto.
        const { data: updatedQuote, error: quoteError } = await sb
          .from("quotes")
          .update({
            status: newStatus,
            updated_at: new Date().toISOString()
          })
          .eq("id", id)
          .select("id, reservation_id, status")
          .maybeSingle();

        if (quoteError) throw quoteError;
        if (!updatedQuote) {
          throw new Error("No se encontró el presupuesto que intentas actualizar.");
        }

        // Al aceptar el presupuesto, confirmar la solicitud vinculada
        // siempre que todavía esté pendiente.
        if (newStatus === "accepted") {
          if (!updatedQuote.reservation_id) {
            throw new Error(
              "El presupuesto se aceptó, pero no tiene una solicitud vinculada."
            );
          }

          const { data: relatedReservation, error: reservationReadError } = await sb
            .from("reservations")
            .select("id, status")
            .eq("id", updatedQuote.reservation_id)
            .maybeSingle();

          if (reservationReadError) throw reservationReadError;
          if (!relatedReservation) {
            throw new Error(
              "El presupuesto se aceptó, pero no se encontró su solicitud vinculada."
            );
          }

          // No sobrescribir solicitudes ya completadas o canceladas.
          if (relatedReservation.status === "pending") {
            const { data: confirmedReservation, error: reservationUpdateError } =
              await sb
                .from("reservations")
                .update({ status: "confirmed" })
                .eq("id", relatedReservation.id)
                .eq("status", "pending")
                .select("id, status")
                .maybeSingle();

            if (reservationUpdateError) throw reservationUpdateError;

            if (!confirmedReservation) {
              throw new Error(
                "El presupuesto se aceptó, pero la solicitud no pudo pasar a Confirmada. Actualiza el panel y comprueba su estado."
              );
            }
          }
        }

        await loadAll();

        showMessage(
          $("#admin-msg"),
          newStatus === "accepted"
            ? "Presupuesto aceptado. La solicitud vinculada se ha confirmado si estaba pendiente."
            : "Estado del presupuesto actualizado."
        );

      } catch (error) {
        console.error("Error al actualizar el estado del presupuesto:", error);

        showMessage(
          $("#admin-msg"),
          "No se pudo completar la actualización: " + error.message,
          true
        );

        await loadAll();
      } finally {
        select.disabled = false;
      }
    });
  });

  // PREPARE WHATSAPP
  container.querySelectorAll("[data-whatsapp-quote]").forEach((button) => {
    button.addEventListener("click", () => {
      openQuoteMessage(
        button.dataset.whatsappQuote,
        "whatsapp"
      );
    });
  });

  // PREPARE EMAIL
  container.querySelectorAll("[data-email-quote]").forEach((button) => {
    button.addEventListener("click", () => {
      openQuoteMessage(
        button.dataset.emailQuote,
        "email"
      );
    });
  });

  return true;
}

// PREPARE WHATSAPP OR EMAIL MESSAGE
async function openQuoteMessage(quoteId, channel) {
  const quote = quotes.find(
    (item) => String(item.id) === String(quoteId)
  );

  if (!quote) return;

  const { data: reservation, error } = await sb
    .from("reservations")
    .select("*")
    .eq("id", quote.reservation_id)
    .single();

  if (error || !reservation) {
    showMessage(
      $("#admin-msg"),
      "No se pudieron recuperar los datos de la reserva.",
      true
    );
    return;
  }

  const language = [
    "es",
    "en",
    "fr"
  ].includes(reservation.language)
    ? reservation.language
    : "es";

  const locales = {
    es: "es-ES",
    en: "en-GB",
    fr: "fr-FR"
  };

  const translations = {
    es: {
      subject: "Presupuesto JHONAS PREMIUM",
      greeting: `Hola ${reservation.customer_name || ""},`,
      thanks: "Gracias por contactar con JHONAS PREMIUM.",
      route: "Trayecto",
      date: "Fecha",
      time: "Hora",
      quote: "Presupuesto",
      conditions: "Condiciones",
      validUntil: "Presupuesto válido hasta",
      closing: "Si estás conforme o necesitas alguna aclaración, puedes responder a este mensaje.",
      brand: "Transporte ejecutivo",
      prompt: "Puedes revisar y modificar el mensaje antes de abrirlo:"
    },
    en: {
      subject: "JHONAS PREMIUM quotation",
      greeting: `Hello ${reservation.customer_name || ""},`,
      thanks: "Thank you for contacting JHONAS PREMIUM.",
      route: "Journey",
      date: "Date",
      time: "Time",
      quote: "Quotation",
      conditions: "Conditions",
      validUntil: "Quotation valid until",
      closing: "If you are happy with this quotation or need any further information, please reply to this message.",
      brand: "Executive transport",
      prompt: "You can review and edit the message before opening it:"
    },
    fr: {
      subject: "Devis JHONAS PREMIUM",
      greeting: `Bonjour ${reservation.customer_name || ""},`,
      thanks: "Merci d'avoir contacté JHONAS PREMIUM.",
      route: "Trajet",
      date: "Date",
      time: "Heure",
      quote: "Devis",
      conditions: "Conditions",
      validUntil: "Devis valable jusqu'au",
      closing: "Si ce devis vous convient ou si vous souhaitez obtenir des précisions, vous pouvez répondre à ce message.",
      brand: "Transport exécutif",
      prompt: "Vous pouvez vérifier et modifier le message avant de l'ouvrir :"
    }
  };

  const text = translations[language];

  const formattedTotal = new Intl.NumberFormat(
    locales[language],
    {
      style: "currency",
      currency: quote.currency || "EUR"
    }
  ).format(Number(quote.total || 0));

  const lines = [
    text.greeting,
    "",
    text.thanks,
    "",
    `${text.route}: ${reservation.origin || "—"} → ${reservation.destination || "—"}`,
    `${text.date}: ${reservation.travel_date || "—"}`,
    `${text.time}: ${reservation.travel_time || "—"}`,
    "",
    `${text.quote}: ${formattedTotal}`
  ];

  if (quote.conditions) {
    lines.push(
      "",
      `${text.conditions}: ${quote.conditions}`
    );
  }

  if (quote.valid_until) {
    lines.push(
      "",
      `${text.validUntil}: ${new Date(
        quote.valid_until
      ).toLocaleDateString(locales[language])}`
    );
  }

  lines.push(
    "",
    text.closing,
    "",
    "JHONAS PREMIUM",
    text.brand
  );

  const defaultMessage = lines.join("\n");

  const body = prompt(
    text.prompt,
    defaultMessage
  );

  if (body === null) return;

  const subject = text.subject;

  let url = "";
  let recipient = "";

  if (channel === "whatsapp") {
    recipient =
      digits(reservation.phone) ||
      digits(WHATSAPP_NUMBER);

    if (!recipient) {
      showMessage(
        $("#admin-msg"),
        "No hay un número de teléfono disponible.",
        true
      );
      return;
    }

    url = `https://wa.me/${recipient}?text=${encodeURIComponent(body)}`;

  } else {
    recipient = reservation.email || "";

    if (!recipient) {
      showMessage(
        $("#admin-msg"),
        "Esta reserva no tiene correo electrónico.",
        true
      );
      return;
    }

    url =
      `mailto:${encodeURIComponent(recipient)}` +
      `?subject=${encodeURIComponent(subject)}` +
      `&body=${encodeURIComponent(body)}`;
  }

  window.open(
    url,
    "_blank",
    "noopener,noreferrer"
  );

  const { error: logError } = await sb
    .from("quote_messages")
    .insert({
      quote_id: quote.id,
      channel,
      recipient,
      subject: channel === "email" ? subject : null,
      message_body: body,
      status: "opened",
      sent_at: null
    });

  if (logError) {
    showMessage(
      $("#admin-msg"),
      "El mensaje se abrió, pero no se pudo guardar en el historial: " + logError.message,
      true
    );
    return;
  }

  showMessage(
    $("#admin-msg"),
    "Mensaje preparado y registrado. Recuerda enviarlo desde WhatsApp o tu correo."
  );

  await loadQuotes();
}

// AUTH STATE
if (sb) {
  sb.auth.onAuthStateChange((event, session) => {
    if (event === "SIGNED_OUT" || !session) {
      void stopReservationsRealtime();

      loginPanel?.classList.remove("hidden");
      dashboard?.classList.add("hidden");
    }
  });

  initialize();
}
