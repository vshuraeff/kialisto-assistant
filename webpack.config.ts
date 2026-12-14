import path from 'path';
import webpack, { type Compiler, type Configuration } from 'webpack';
import VirtualModulesPlugin from 'webpack-virtual-modules';

import { getPluginJson } from './.config/bundler/utils.ts';
import baseConfig, { type Env } from './.config/webpack/webpack.config.ts';

// src/plugin.json is the only definition of the plugin id and display name.
// PLUGIN_ID and PLUGIN_NAME override it for one build, see docs/installation.md.
const defaults = getPluginJson();
const id: string = process.env.PLUGIN_ID || defaults.id;
const name: string = process.env.PLUGIN_NAME || defaults.name;

const applyIdentity = (pluginJson: string) => ({
  ...JSON.parse(pluginJson.replaceAll('%PLUGIN_ID%', id)),
  id,
  name,
});

/** Gives the plugin.json that the scaffold copies to dist the same identity as the bundle. */
class PluginJsonIdentityPlugin {
  apply(compiler: Compiler) {
    compiler.hooks.thisCompilation.tap('PluginJsonIdentityPlugin', (compilation) => {
      compilation.hooks.processAssets.tap(
        { name: 'PluginJsonIdentityPlugin', stage: webpack.Compilation.PROCESS_ASSETS_STAGE_SUMMARIZE },
        () => {
          compilation.updateAsset('plugin.json', (source) => {
            const content = JSON.stringify(applyIdentity(source.source().toString()), null, 2);
            return new webpack.sources.RawSource(content);
          });
        }
      );
    });
  }
}

const config = async (env: Env): Promise<Configuration> => {
  const base = await baseConfig(env);

  // the scaffold writes the default id into these two plugins when it creates them
  const plugins = (base.plugins ?? []).flatMap((plugin) => {
    if (plugin instanceof webpack.BannerPlugin && typeof plugin.options.banner === 'string') {
      const banner = plugin.options.banner.replaceAll(defaults.id, id);
      return new webpack.BannerPlugin({ ...plugin.options, banner });
    }
    return plugin instanceof VirtualModulesPlugin ? [] : plugin;
  });

  return {
    ...base,
    optimization: {
      ...base.optimization,
      splitChunks: {
        cacheGroups: {
          // Load the tool implementations in parallel with the chat, before it registers its sources.
          assistantTools: {
            test: /[\\/]src[\\/]tools[\\/](dashboard|alerting)[\\/]/,
            chunks: 'async',
          },
        },
      },
    },
    cache: {
      type: 'filesystem',
      // the identity is not part of any source file, so the cache has to be keyed by it
      version: `${id}|${name}`,
      // the copy of plugin.json in dist came from a stale cache entry after plugin.json changed
      buildDependencies: {
        config: [path.resolve(process.cwd(), 'webpack.config.ts'), path.resolve(process.cwd(), 'src', 'plugin.json')],
      },
    },
    externals: [
      ...(Array.isArray(base.externals) ? base.externals : []),
      // grafana shares it, and the bundle must not carry a second react renderer
      'react-dom/client',
    ],
    module: {
      ...base.module,
      rules: [
        ...(base.module?.rules ?? []),
        { test: /[\\/]src[\\/]plugin\.json$/, type: 'json', parser: { parse: applyIdentity } },
      ],
    },
    output: { ...base.output, publicPath: `public/plugins/${id}/`, uniqueName: id },
    plugins: [
      ...plugins,
      new VirtualModulesPlugin({
        'node_modules/grafana-public-path.js': `
import amdMetaModule from 'amd-module';

__webpack_public_path__ =
  amdMetaModule && amdMetaModule.uri
    ? amdMetaModule.uri.slice(0, amdMetaModule.uri.lastIndexOf('/') + 1)
    : 'public/plugins/${id}/';
`,
      }),
      new PluginJsonIdentityPlugin(),
    ],
  };
};

export default config;
