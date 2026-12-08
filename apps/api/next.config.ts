import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  // Keep Node-only drivers and native addons out of the bundler. re2 is a .node addon (P2.6 D4). undici is the
  // lakeFS keep-alive agent (P2.12 D3); bundling it breaks its Node internals.
  serverExternalPackages: ['postgres', 're2', 'undici'],
  poweredByHeader: false,
};

export default nextConfig;
