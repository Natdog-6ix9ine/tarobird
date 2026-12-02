# Calculator

Calculator is listed as an official desktop side-panel plugin. The App installs
the pinned package and renders the panel from built-in code. The same markup,
styles, and arithmetic run offline in the standalone HTML. The calculator has
no third-party runtime dependencies and does not require a Host connection to
perform calculations. Clipboard writes in the App use the plugin confirmation
dialog.

After installing the repository's locked development dependencies, build and
verify the standalone package from the repository root.

```sh
node --import tsx integrations/calculator/build.mjs
node --import tsx integrations/calculator/build.mjs --check
```

For a new plugin version, update the manifest's version, source revision,
SHA-256 and size to match the reviewed build. Publish the identical HTML in
the [plugin release repository](https://github.com/cloveric/tarobird-plugins).
