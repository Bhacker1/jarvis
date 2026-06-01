import type { NextConfig } from "next";
import path from "node:path";

const nextConfig: NextConfig = {
  output: "export",
  images: { unoptimized: true },
  trailingSlash: true,
  transpilePackages: ["@jarvis/shared"],
  // Pin the workspace root (a stray lockfile in $HOME otherwise confuses inference).
  turbopack: { root: path.resolve(import.meta.dirname, "../..") },
  typescript: { ignoreBuildErrors: false },
};

export default nextConfig;
