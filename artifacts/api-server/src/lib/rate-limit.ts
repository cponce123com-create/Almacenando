import rateLimit from "express-rate-limit";

// Helper: skip rate limiting in development, or when explicitly disabled in production
const shouldSkip = () => process.env.NODE_ENV === "test" || process.env.DISABLE_RATE_LIMIT === "true";

/** 10 login attempts per 15 minutes per IP */
export const authLoginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Demasiados intentos de inicio de sesión. Espera 15 minutos antes de intentar de nuevo." },
  skip: shouldSkip,
});

/** 3 death report submissions per hour per IP */
export const deathReportLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 3,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Has enviado demasiados reportes. Espera una hora antes de intentar de nuevo." },
  skip: shouldSkip,
});

/** 10 lookups per 15 minutes per IP (looser, but prevents enumeration) */
export const lookupLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Demasiadas consultas. Espera 15 minutos." },
  skip: shouldSkip,
});

/** 10 destructive (DELETE /all) requests per 15 minutes per IP */
export const destructiveActionLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Demasiadas operaciones destructivas. Espera 15 minutos antes de intentar de nuevo." },
  skip: shouldSkip,
});

/** 3 password reset requests per hour per IP */
export const passwordResetLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 3,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Demasiados intentos de restablecimiento. Espera una hora antes de intentar de nuevo." },
  skip: shouldSkip,
});

/** 20 refresh attempts per 15 minutes per IP */
export const refreshTokenLimiter = rateLimit({
   windowMs: 15 * 60 * 1000,
   limit: 20,
   standardHeaders: "draft-7",
   legacyHeaders: false,
   message: { error: "Demasiadas solicitudes de renovación. Espera 15 minutos antes de intentar de nuevo." },
   skip: shouldSkip,
 });

 /** 10 AI/LLM requests per 15 minutes per IP.
 * Applies to /api/compatibility, /api/msds/:productId/extract and any other Gemini-backed route.
 * This prevents cost spikes from abusive or accidental looping clients.
 */
export const aiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Demasiadas consultas de IA. Espera 15 minutos antes de intentar de nuevo." },
  skip: shouldSkip,
});

/** 2000 requests per 15 minutes per IP — general API catch-all.
 *  Todo el almacén sale por la misma IP, así que el límite se reparte entre todos los equipos. */
export const generalApiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 2000,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Demasiadas solicitudes. Intenta más tarde." },
  skip: shouldSkip,
});
