import { TRADE_PRESETS } from "../clients/presets.js";

function esc(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function renderSelfSetupHtml(params: {
  token: string;
  companyName?: string;
  error?: string;
}): string {
  if (params.error) {
    return `<!doctype html>
<html lang="en-GB">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Setup link</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 0; padding: 20px; background: #f5f7fa; color: #1a202c; }
    .card { background: #fff; border-radius: 12px; padding: 18px; max-width: 560px; margin: 24px auto; }
  </style>
</head>
<body>
  <div class="card">
    <h1>This setup link cannot be used</h1>
    <p>${esc(params.error)}</p>
  </div>
</body>
</html>`;
  }

  const presets = TRADE_PRESETS.map(
    (preset) =>
      `<button type="button" class="preset-btn" data-preset="${esc(preset.id)}">${esc(preset.label)}</button>`
  ).join("");

  return `<!doctype html>
<html lang="en-GB">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Set up your receptionist</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 0; padding: 16px; background: #f5f7fa; color: #1a202c; }
    .card { background: #fff; border-radius: 12px; padding: 18px; max-width: 640px; margin: 0 auto 16px; }
    h1, h2 { margin-top: 0; }
    .muted { color: #4a5568; }
    label { display: block; font-size: 14px; font-weight: 600; margin: 12px 0 6px; }
    input, textarea, select { width: 100%; box-sizing: border-box; padding: 12px; border: 1px solid #cbd5e0; border-radius: 8px; font-size: 16px; }
    .btn, .preset-btn, .day-btn { border: 0; border-radius: 8px; padding: 12px 14px; font-size: 15px; font-weight: 600; cursor: pointer; background: #edf2f7; min-height: 44px; }
    .btn-primary { background: #2b6cb0; color: #fff; }
    .preset-btn.active, .day-btn.active { background: #2b6cb0; color: #fff; }
    .row { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 10px; }
    .service-row { display: grid; gap: 8px; margin-bottom: 8px; }
    .step { display: none; }
    .step.active { display: block; }
    #status { font-weight: 600; margin-top: 12px; }
    @media (min-width: 640px) { .service-row { grid-template-columns: 2fr 1fr 1fr auto; } }
  </style>
</head>
<body>
  <div class="card">
    <h1>Set up your receptionist</h1>
    <p class="muted">Fill this in for your business only. When you send it, it stays as a draft until it is checked and switched on.</p>
    <p class="muted" id="stepLabel">Step 1 of 6</p>

    <section class="step active" data-step="1">
      <h2>Business name and type</h2>
      <label for="companyName">Business name</label>
      <input id="companyName" type="text" placeholder="e.g. Harbour Dental Care" />
      <label>Business type</label>
      <div class="row" id="presetRow">${presets}</div>
    </section>

    <section class="step" data-step="2">
      <h2>Opening hours</h2>
      <p class="muted">Tap the days you are open, then set the times.</p>
      <div class="row" id="dayRow"></div>
      <div class="row">
        <button type="button" class="btn" id="hoursWeekdays">Weekdays</button>
        <button type="button" class="btn" id="hoursWeekdaysSat">Weekdays + Saturday</button>
        <button type="button" class="btn" id="hoursEveryDay">Every day</button>
      </div>
      <label for="hoursStart">Opens</label>
      <input id="hoursStart" type="time" value="09:00" />
      <label for="hoursEnd">Closes</label>
      <input id="hoursEnd" type="time" value="17:30" />
      <label><input type="checkbox" id="satDifferent" /> Saturday has different hours</label>
      <div id="satHours" hidden>
        <label for="satStart">Saturday opens</label>
        <input id="satStart" type="time" value="09:00" />
        <label for="satEnd">Saturday closes</label>
        <input id="satEnd" type="time" value="13:00" />
      </div>
    </section>

    <section class="step" data-step="3">
      <h2>Services and prices</h2>
      <p class="muted">Prices are optional. Leave a price blank if you prefer to quote later.</p>
      <div id="servicesBox"></div>
      <button type="button" class="btn" id="addServiceBtn">+ Add another service</button>
    </section>

    <section class="step" data-step="4">
      <h2>Your mobile and transfer number</h2>
      <label for="ownerMobile">Your UK mobile</label>
      <input id="ownerMobile" type="tel" placeholder="07700 900123" />
      <label for="transferNumber">Number to transfer calls to</label>
      <input id="transferNumber" type="tel" placeholder="Leave blank to use your mobile" />
      <label for="ownerEmail">Email for the calendar setup link (optional)</label>
      <input id="ownerEmail" type="email" placeholder="you@example.co.uk" />
    </section>

    <section class="step" data-step="5">
      <h2>Greeting</h2>
      <label for="ringFirstSeconds">Ring your phone first for (seconds)</label>
      <input id="ringFirstSeconds" type="number" min="5" max="60" value="20" />
      <label for="greeting">Greeting callers hear</label>
      <textarea id="greeting" rows="3"></textarea>
      <p class="muted">The greeting must include your business name.</p>
    </section>

    <section class="step" data-step="6">
      <h2>Check and send</h2>
      <div id="reviewBox" class="muted"></div>
      <p class="muted">You can connect a calendar now, or leave the built-in diary in place. If Google says this app is not verified, tap Advanced, then continue.</p>
      <div class="row">
        <a class="btn" id="connectGoogle" href="#">Connect Google Calendar</a>
        <a class="btn" id="connectOutlook" href="#">Connect Outlook</a>
      </div>
    </section>

    <div class="row">
      <button type="button" class="btn" id="backBtn">Back</button>
      <button type="button" class="btn btn-primary" id="nextBtn">Next</button>
    </div>
    <div id="status"></div>
  </div>
  <script>
    const token = ${JSON.stringify(params.token)};
    const presets = ${JSON.stringify(TRADE_PRESETS).replace(/</g, "\\u003c")};
    const days = ["Sun","Mon","Tue","Wed","Thu","Fri","Sat"];
    let step = 1;
    let selectedDays = [1,2,3,4,5];
    let presetId = "";

    function setStatus(message, isError) {
      const el = document.getElementById("status");
      el.textContent = message || "";
      el.style.color = isError ? "#c53030" : "#276749";
    }

    function showStep(next) {
      step = next;
      document.querySelectorAll(".step").forEach((panel) => panel.classList.toggle("active", Number(panel.dataset.step) === step));
      document.getElementById("stepLabel").textContent = "Step " + step + " of 6";
      document.getElementById("backBtn").hidden = step === 1;
      document.getElementById("nextBtn").textContent = step === 6 ? "Send for review" : "Next";
      if (step === 6) fillReview();
    }

    function renderDays() {
      document.getElementById("dayRow").innerHTML = days.map((name, idx) =>
        '<button type="button" class="day-btn' + (selectedDays.indexOf(idx) >= 0 ? " active" : "") + '" data-day="' + idx + '">' + name + "</button>"
      ).join("");
    }

    function addServiceRow(service) {
      const box = document.getElementById("servicesBox");
      const row = document.createElement("div");
      row.className = "service-row";
      row.innerHTML = '<input type="text" class="svc-name" placeholder="Service name" />' +
        '<input type="text" class="svc-price" placeholder="Price £ (optional)" />' +
        '<input type="text" class="svc-note" placeholder="Note, e.g. free quote or from £60" />' +
        '<input type="text" class="svc-duration" placeholder="Minutes" />' +
        '<button type="button" class="btn svc-remove">Remove</button>';
      row.querySelector(".svc-name").value = service && service.name ? service.name : "";
      row.querySelector(".svc-price").value = service && service.fixedPriceGbp != null ? String(service.fixedPriceGbp) : (service && service.price != null ? String(service.price) : "");
      row.querySelector(".svc-note").value = service && service.priceNote ? service.priceNote : "";
      row.querySelector(".svc-duration").value = service && (service.durationMinutes || service.duration) ? String(service.durationMinutes || service.duration) : "60";
      row.querySelector(".svc-remove").addEventListener("click", () => row.remove());
      box.appendChild(row);
    }

    function readServices() {
      return Array.from(document.querySelectorAll("#servicesBox .service-row")).map((row) => ({
        name: row.querySelector(".svc-name").value,
        price: row.querySelector(".svc-price").value,
        priceNote: row.querySelector(".svc-note").value,
        duration: row.querySelector(".svc-duration").value,
      })).filter((row) => row.name.trim());
    }

    function applyPreset(id) {
      const preset = presets.find((row) => row.id === id);
      if (!preset) return;
      presetId = preset.id;
      document.querySelectorAll("#presetRow .preset-btn").forEach((btn) => btn.classList.toggle("active", btn.dataset.preset === id));
      selectedDays = (preset.openingHours && preset.openingHours.days) || [1,2,3,4,5];
      document.getElementById("hoursStart").value = (preset.openingHours && preset.openingHours.start) || "09:00";
      document.getElementById("hoursEnd").value = (preset.openingHours && preset.openingHours.end) || "17:30";
      renderDays();
      const box = document.getElementById("servicesBox");
      box.innerHTML = "";
      (preset.services || []).forEach(addServiceRow);
      const name = document.getElementById("companyName").value || "your business";
      if (!document.getElementById("greeting").value) {
        document.getElementById("greeting").value = (preset.greeting || "").replace("{{companyName}}", name);
      }
    }

    function payload() {
      return {
        companyName: document.getElementById("companyName").value,
        preset: presetId,
        openingHours: selfSetupHours(),
        services: readServices(),
        ownerMobile: document.getElementById("ownerMobile").value,
        transferNumber: document.getElementById("transferNumber").value,
        ownerEmail: document.getElementById("ownerEmail").value,
        ringFirstSeconds: document.getElementById("ringFirstSeconds").value,
        greeting: document.getElementById("greeting").value,
        submit: step === 6,
      };
    }

    function selfSetupHours() {
      const start = document.getElementById("hoursStart").value;
      const end = document.getElementById("hoursEnd").value;
      const windows = selectedDays.map((day) => {
        if (day === 6 && document.getElementById("satDifferent").checked) {
          return { day: day, start: document.getElementById("satStart").value, end: document.getElementById("satEnd").value };
        }
        return { day: day, start: start, end: end };
      });
      return { days: selectedDays, start: start, end: end, windows: windows };
    }

    function fillReview() {
      const data = payload();
      document.getElementById("reviewBox").innerHTML =
        "<p><strong>" + (data.companyName || "Your business") + "</strong></p>" +
        "<p>Hours: " + data.openingHours.start + "–" + data.openingHours.end + "</p>" +
        "<p>Mobile: " + (data.ownerMobile || "not set") + "</p>" +
        "<p>Greeting: " + (data.greeting || "") + "</p>";
    }

    async function load() {
      const res = await fetch("/api/self-setup/" + encodeURIComponent(token));
      const json = await res.json();
      if (!res.ok) {
        setStatus(json.error || "This setup link cannot be used.", true);
        return;
      }
      const client = json.client || {};
      document.getElementById("companyName").value = client.companyName && client.companyName !== "New client" ? client.companyName : "";
      document.getElementById("ownerMobile").value = client.ownerMobile || "";
      document.getElementById("transferNumber").value = client.transferNumber || "";
      document.getElementById("ownerEmail").value = client.ownerEmail || "";
      document.getElementById("ringFirstSeconds").value = client.ringFirstSeconds || 20;
      document.getElementById("greeting").value = client.greeting || "";
      if (client.openingHours && client.openingHours.days) {
        selectedDays = client.openingHours.days;
        document.getElementById("hoursStart").value = client.openingHours.start || "09:00";
        document.getElementById("hoursEnd").value = client.openingHours.end || "17:30";
      }
      renderDays();
      const box = document.getElementById("servicesBox");
      box.innerHTML = "";
      (client.services && client.services.length ? client.services : [{}]).forEach(addServiceRow);
      if (client.preset) applyPreset(client.preset);
      document.getElementById("connectGoogle").href = "/self-setup/" + encodeURIComponent(token) + "/calendar/google";
      document.getElementById("connectOutlook").href = "/self-setup/" + encodeURIComponent(token) + "/calendar/outlook";
      if (client.reviewStatus === "awaiting_review") {
        setStatus("Thank you. Your details are with us for review.");
      }
    }

    document.getElementById("presetRow").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-preset]");
      if (btn) applyPreset(btn.dataset.preset);
    });
    document.getElementById("dayRow").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-day]");
      if (!btn) return;
      const day = Number(btn.dataset.day);
      selectedDays = selectedDays.indexOf(day) >= 0 ? selectedDays.filter((d) => d !== day) : selectedDays.concat([day]).sort();
      renderDays();
    });
    document.getElementById("hoursWeekdays").addEventListener("click", () => { selectedDays = [1,2,3,4,5]; renderDays(); });
    document.getElementById("hoursWeekdaysSat").addEventListener("click", () => { selectedDays = [1,2,3,4,5,6]; renderDays(); });
    document.getElementById("hoursEveryDay").addEventListener("click", () => { selectedDays = [0,1,2,3,4,5,6]; renderDays(); });
    document.getElementById("satDifferent").addEventListener("change", () => {
      document.getElementById("satHours").hidden = !document.getElementById("satDifferent").checked;
    });
    document.getElementById("addServiceBtn").addEventListener("click", () => addServiceRow({}));
    document.getElementById("backBtn").addEventListener("click", () => showStep(Math.max(1, step - 1)));
    document.getElementById("nextBtn").addEventListener("click", async () => {
      const body = payload();
      const res = await fetch("/api/self-setup/" + encodeURIComponent(token), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const json = await res.json();
      if (!res.ok) {
        setStatus(json.error || "Please check those details.", true);
        return;
      }
      if (step < 6) {
        showStep(step + 1);
        setStatus("");
        return;
      }
      if (json.missing && json.missing.length) {
        setStatus(json.missing[0].question, true);
        return;
      }
      setStatus("Thank you. Your details are saved and waiting for review.");
    });
    renderDays();
    showStep(1);
    load();
  </script>
</body>
</html>`;
}
