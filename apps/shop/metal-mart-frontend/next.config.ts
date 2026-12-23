import type { NextConfig } from "next";

const basePath = process.env.NEXT_BASE_PATH ?? "";

const nextConfig: NextConfig = {
  basePath: basePath || undefined,
  assetPrefix: basePath || undefined,
  env: {
    NEXT_PUBLIC_BASE_PATH: basePath,
  },
  // `next dev` run under mirrord serves pages requested through the cluster's
  // hostnames, so its dev assets and HMR socket must accept them as origins.
  allowedDevOrigins: ["playground.metalbear.dev", "**.playground.metalbear.dev"],
  async rewrites() {
    return [
      // Internal cloud agents dashboard is a static file in public/; serve it
      // at an extension-less URL so it reads like the other shop routes.
      { source: "/cloud-agents", destination: "/cloud-agents.html" },
      // Software Factory demo board: the same agent runs, shown as stations.
      { source: "/software-factory", destination: "/software-factory.html" },
    ];
  },
};

export default nextConfig;
