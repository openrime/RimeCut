export const webEnv = {
  NODE_ENV: (import.meta.env.MODE === "development" ? "development" : "production") as
    | "development"
    | "production"
    | "test",
  ANALYZE: undefined as string | undefined,
  NEXT_RUNTIME: undefined as "nodejs" | "edge" | undefined,
  NEXT_PUBLIC_SITE_URL: "http://localhost:5173",
  DATABASE_URL: "postgres://localhost/rimecut",
  UPSTASH_REDIS_REST_URL: "http://localhost",
  UPSTASH_REDIS_REST_TOKEN: "offline",
};

export type WebEnv = typeof webEnv;
