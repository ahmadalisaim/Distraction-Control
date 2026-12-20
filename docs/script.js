// Distraction Control — GitHub Pages Interactive Scripts

(() => {
  // 1. Scroll-reveal animations
  const reveals = document.querySelectorAll(".reveal");
  if ("IntersectionObserver" in window) {
    const io = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            entry.target.classList.add("is-visible");
            io.unobserve(entry.target);
          }
        }
      },
      { threshold: 0.14 }
    );
    reveals.forEach((el) => io.observe(el));
  } else {
    reveals.forEach((el) => el.classList.add("is-visible"));
  }

  // 2. Fetch live GitHub star count (gracefully optional)
  const navStars = document.getElementById("navStarCount");
  const heroStars = document.getElementById("heroStarCount");
  fetch("https://api.github.com/repos/ahmadalisaim/Distraction-Control")
    .then((r) => (r.ok ? r.json() : null))
    .then((data) => {
      if (!data || typeof data.stargazers_count !== "number") return;
      const count = String(data.stargazers_count);
      if (navStars) {
        navStars.textContent = count;
        navStars.hidden = false;
      }
      if (heroStars) {
        heroStars.textContent = count;
        heroStars.hidden = false;
      }
    })
    .catch(() => {});

  // 3. Copy git clone command
  const copyBtn = document.getElementById("copyCloneBtn");
  const cloneCmd = document.getElementById("cloneCmd");
  if (copyBtn && cloneCmd) {
    copyBtn.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(cloneCmd.textContent.trim());
        const prev = copyBtn.textContent;
        copyBtn.textContent = "Copied!";
        setTimeout(() => {
          copyBtn.textContent = prev;
        }, 1600);
      } catch {
        // Clipboard unavailable.
      }
    });
  }

  // 4. Interactive particle dissolve demo in hero browser mockup
  const stage = document.getElementById("demoStage");
  const canvas = document.getElementById("demoCanvas");
  const resetBtn = document.getElementById("demoResetBtn");
  const countEl = document.getElementById("mockHiddenCount");
  const distractions = document.querySelectorAll(".mock-distraction");

  if (!stage || !canvas) return;
  const ctx = canvas.getContext("2d");
  let particles = [];
  let rafId = null;

  function resizeCanvas() {
    const rect = stage.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.max(1, Math.round(rect.width * dpr));
    canvas.height = Math.max(1, Math.round(rect.height * dpr));
    if (ctx) ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  function updateCount() {
    if (!countEl) return;
    const hidden = document.querySelectorAll(".mock-distraction.is-hidden").length;
    countEl.textContent = `${hidden} hidden`;
  }

  function spawnDissolve(el) {
    if (!ctx) return;
    resizeCanvas();
    const stageRect = stage.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    const left = r.left - stageRect.left;
    const top = r.top - stageRect.top;
    const palette = [
      "rgba(255,255,255,0.92)",
      "rgba(130,192,255,0.9)",
      "rgba(10,132,255,0.88)",
      "rgba(205,220,245,0.85)",
    ];
    const now = performance.now();
    const count = Math.max(48, Math.min(90, Math.round(Math.sqrt(r.width * r.height) * 0.45)));

    for (let i = 0; i < count; i += 1) {
      const angle = -Math.PI * 0.85 + Math.random() * Math.PI * 0.7;
      const speed = 40 + Math.random() * 120;
      particles.push({
        x: left + Math.random() * r.width,
        y: top + Math.random() * r.height,
        vx: Math.cos(angle) * speed + (Math.random() - 0.5) * 30,
        vy: Math.sin(angle) * speed - Math.random() * 20,
        size: 3 + Math.random() * 5,
        rot: Math.random() * Math.PI,
        vRot: (Math.random() - 0.5) * 6,
        color: palette[Math.floor(Math.random() * palette.length)],
        start: now + Math.random() * 45,
        dur: 380 + Math.random() * 180,
      });
    }

    if (rafId === null) rafId = requestAnimationFrame(step);
  }

  function step(now) {
    if (!ctx) return;
    const rect = stage.getBoundingClientRect();
    ctx.clearRect(0, 0, rect.width, rect.height);
    const keep = [];
    for (const p of particles) {
      const elapsed = now - p.start;
      if (elapsed < 0) {
        keep.push(p);
        continue;
      }
      const t = elapsed / p.dur;
      if (t >= 1) continue;
      const dt = elapsed / 1000;
      ctx.save();
      ctx.globalAlpha = 1 - Math.pow(t, 1.6);
      ctx.translate(p.x + p.vx * dt, p.y + p.vy * dt);
      ctx.rotate(p.rot + p.vRot * dt);
      ctx.fillStyle = p.color;
      const s = p.size * (1 - t * 0.45);
      ctx.beginPath();
      ctx.roundRect(-s / 2, -s / 2, s, s, 1.5);
      ctx.fill();
      ctx.restore();
      keep.push(p);
    }
    particles = keep;
    if (particles.length > 0) {
      rafId = requestAnimationFrame(step);
    } else {
      ctx.clearRect(0, 0, rect.width, rect.height);
      rafId = null;
    }
  }

  distractions.forEach((el) => {
    el.addEventListener("click", () => {
      if (el.classList.contains("is-hidden")) return;
      spawnDissolve(el);
      el.classList.add("is-hidden");
      updateCount();
    });
  });

  if (resetBtn) {
    resetBtn.addEventListener("click", () => {
      distractions.forEach((el) => el.classList.remove("is-hidden"));
      updateCount();
    });
  }

  window.addEventListener("resize", resizeCanvas);
  resizeCanvas();
  updateCount();
})();
