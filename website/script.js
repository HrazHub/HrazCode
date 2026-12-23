(() => {
  "use strict";

  const header = document.querySelector(".site-header");
  const menuBtn = document.getElementById("menuBtn");
  const mobileNav = document.getElementById("mobileNav");
  const lightbox = document.getElementById("lightbox");
  const lightboxImg = document.getElementById("lightboxImg");
  const lightboxClose = document.getElementById("lightboxClose");
  let lastFocus = null;

  const onScroll = () => {
    if (header) header.classList.toggle("scrolled", window.scrollY > 8);
  };
  window.addEventListener("scroll", onScroll, { passive: true });
  onScroll();

  const setMenu = (open) => {
    if (!menuBtn || !mobileNav) return;
    menuBtn.setAttribute("aria-expanded", String(open));
    mobileNav.classList.toggle("open", open);
  };

  if (menuBtn && mobileNav) {
    menuBtn.addEventListener("click", () => {
      setMenu(menuBtn.getAttribute("aria-expanded") !== "true");
    });

    mobileNav.querySelectorAll("a").forEach((link) => {
      link.addEventListener("click", () => setMenu(false));
    });

    document.addEventListener("click", (event) => {
      if (menuBtn.getAttribute("aria-expanded") !== "true") return;
      if (menuBtn.contains(event.target) || mobileNav.contains(event.target)) return;
      setMenu(false);
    });

    window.addEventListener("resize", () => {
      if (window.innerWidth > 900) setMenu(false);
    });
  }

  const openLightbox = (src, alt) => {
    if (!lightbox || !lightboxImg) return;
    lastFocus = document.activeElement;
    lightboxImg.src = src;
    lightboxImg.alt = alt || "";
    lightbox.classList.add("open");
    lightbox.setAttribute("aria-hidden", "false");
    document.body.classList.add("lightbox-open");
    if (lightboxClose) lightboxClose.focus();
  };

  const closeLightbox = () => {
    if (!lightbox || !lightboxImg || !lightbox.classList.contains("open")) return;
    lightbox.classList.remove("open");
    lightbox.setAttribute("aria-hidden", "true");
    document.body.classList.remove("lightbox-open");
    lightboxImg.removeAttribute("src");
    if (lastFocus && typeof lastFocus.focus === "function") lastFocus.focus();
  };

  document.querySelectorAll("[data-lightbox]").forEach((button) => {
    button.addEventListener("click", () => {
      openLightbox(button.getAttribute("data-lightbox"), button.getAttribute("data-lightbox-alt"));
    });
  });

  if (lightbox) {
    lightbox.addEventListener("click", (event) => {
      if (event.target === lightbox) closeLightbox();
    });
  }
  if (lightboxClose) lightboxClose.addEventListener("click", closeLightbox);

  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    setMenu(false);
    closeLightbox();
  });

  const fallbackCopy = (text) => {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.top = "-1000px";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    try {
      document.execCommand("copy");
    } catch (error) {
      /* Clipboard is unavailable; leave the checksum selectable in the page. */
    }
    area.remove();
  };

  document.querySelectorAll("[data-copy]").forEach((button) => {
    button.addEventListener("click", async () => {
      const text = button.getAttribute("data-copy") || "";
      try {
        await navigator.clipboard.writeText(text);
      } catch (error) {
        fallbackCopy(text);
      }

      const label = button.querySelector("span");
      if (!label) return;
      const original = label.textContent;
      label.textContent = "Copied";
      button.classList.add("copied");
      window.setTimeout(() => {
        label.textContent = original;
        button.classList.remove("copied");
      }, 1600);
    });
  });

  /* Maintenance notice: mirrors HrazHub/HrazCode's notices.json, the same file the app reads.
     When maintenance is on, the page shows it under the header and in the download card; when it is
     turned off, both disappear on the next check. If GitHub can't be reached the page stays as it is. */
  const MAINT_URL = "https://raw.githubusercontent.com/HrazHub/HrazCode/main/notices.json";
  const maintBar = document.getElementById("maintBar");
  const maintKicker = document.getElementById("maintKicker");
  const maintTitle = document.getElementById("maintTitle");
  const maintMsg = document.getElementById("maintMsg");
  const downloadMaint = document.getElementById("downloadMaint");
  const downloadMaintText = document.getElementById("downloadMaintText");

  const applyMaintenance = (data) => {
    const m = (data && data.maintenance) || {};
    const on = typeof m.mode === "string" && m.mode !== "off";
    if (maintBar) maintBar.hidden = !on;
    if (downloadMaint) downloadMaint.hidden = !on;
    document.body.classList.toggle("has-maint", on);
    if (!on) return;

    const es = (navigator.language || "").toLowerCase().startsWith("es");
    const title = (es && m.title_es) || m.title || (es ? "HrazCode está en mantenimiento" : "HrazCode is under maintenance");
    const message = (es && m.message_es) || m.message || "";
    if (maintKicker) maintKicker.textContent = es ? "Mantenimiento" : "Maintenance";
    if (maintTitle) maintTitle.textContent = title;
    if (maintMsg) maintMsg.textContent = message;
    if (downloadMaintText) {
      downloadMaintText.textContent = es
        ? "HrazCode está en mantenimiento ahora mismo: la app mostrará la pantalla de mantenimiento al abrirla. Las descargas siguen disponibles."
        : "HrazCode is under maintenance right now: the app will show the maintenance screen when you open it. Downloads stay available.";
    }
  };

  const loadMaintenance = async () => {
    try {
      const res = await fetch(`${MAINT_URL}?t=${Date.now()}`, { cache: "no-store", mode: "cors" });
      if (!res.ok) return;
      applyMaintenance(await res.json());
    } catch (error) {
      /* No GitHub access: leave the page usable rather than showing a stale maintenance notice. */
    }
  };

  loadMaintenance();
  window.setInterval(loadMaintenance, 5 * 60 * 1000);

  const year = document.getElementById("year");
  if (year) year.textContent = String(new Date().getFullYear());
})();
