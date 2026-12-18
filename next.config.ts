import type { NextConfig } from "next";
import { withWorkflow } from 'workflow/next';

const nextConfig: NextConfig = {
  /* config options here */
  experimental: {
    agentFeedback: true,
  },
  cacheComponents: true,
  // The agent reads policies/* (*.md prompts, *.cedar rules) from disk at
  // runtime: ship them with every serverless function when deploying (Vercel
  // only bundles imported files).
  outputFileTracingIncludes: {
    "/**": ["./policies/**/*"],
  },
  // Cedar's Node build loads its .wasm file from its own folder at runtime,
  // so it must stay a real node_modules package instead of being bundled.
  serverExternalPackages: ["@cedar-policy/cedar-wasm"],
  partialPrefetching: true,
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default withWorkflow(nextConfig);
