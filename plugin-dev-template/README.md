# RimeCut Plugin Development Template

This standalone starter builds a plugin v3 single-file ESM package for discovery by the desktop plugin loader. It is outside the root workspaces.

## Develop

```sh
bun install
bun run typecheck
bun run build
mkdir -p ~/.rimecut/plugins
ln -s "$PWD" ~/.rimecut/plugins/example
```

Outputs are dist/index.js and dist/index.d.ts. Link the whole package directory, or set RIMECUT_PLUGINS_DIR to a directory containing multiple packages. Choose an owned npm scope and stable vendor/plugin identity before distribution.

## Contracts

- Manifest rimecut-plugin.id matches the Feature Module id.
- External runtime code must not import host @/ internals.
- Use @rimecut/api as a type contract. React UI distribution requires a supported shared host runtime.
- The loader checks API version, platforms and dependencies before loading; failures reject the plugin with diagnostics.
- This sample registers a file extension; it does not implement a decoder or complete format.
