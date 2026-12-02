# Currency Converter

Currency Converter is an official desktop side-panel plugin. Its installed
package is pinned by size and SHA-256. The App and standalone HTML share the
same controls, decimal arithmetic and reference rate validation.

The bundled table contains daily EUR observations from the
[European Central Bank's XML feed](https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml).
The panel shows the observation date and whether it came from the bundled
table, a saved table, or an online refresh. The ECB publishes these reference
rates on business days. Cross rates in the converter are calculated from EUR
observations for the same date.

Refresh gets the complete ECB table via [Frankfurter](https://frankfurter.dev/providers/ecb/).
The request includes the provider and EUR base. The amount, selected pair and
manual rate stay in the panel. If refresh fails, the displayed table remains
available. In the App, public rate tables are cached in the scoped plugin
storage when that capability is granted. Enter a manual rate to convert
offline without a reference table, or use the standalone HTML in a browser.

After installing the repository's locked development dependencies, build and
verify the package from the repository root.

```sh
node --import tsx integrations/currency-converter/build.mjs
node --import tsx integrations/currency-converter/build.mjs --check
```

For a new plugin version, update the manifest's version, source revision,
SHA-256 and size to match the reviewed build. Publish the identical HTML in
the [plugin release repository](https://github.com/cloveric/tarobird-plugins).
