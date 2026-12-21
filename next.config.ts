import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // pg and PGlite load optional native code: keep them out of the bundler.
  serverExternalPackages: ["pg", "@electric-sql/pglite"],
  typedRoutes: false,
};

export default nextConfig;
