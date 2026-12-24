# Blocks

Each block is a folder in `blocks/` with four files:

```text
blocks/hero/
  config.yaml      # _id (system-stamped) + display name
  fields.yaml      # bare list of field definitions
  content.yaml     # default values shown in the editor sidebar (required)
  component.svelte
```

The folder name (`hero` here) is the block's stable key — it's what `pages/*.yaml` sections and page-type `allowed_blocks` reference. Renaming the folder breaks references; editing `name` in `config.yaml` only changes the display label in the editor.

## config.yaml

Holds the system-stamped `_id` and the human-readable name shown in the editor sidebar.

```yaml
_id: 8a1q3pf2nv0xkrm
name: Hero
```

`_id` is generated and written back by the dev server on first sync. Omit it when scaffolding a new block; keep it stable thereafter.

## component.svelte

Declare the block's editable fields with Svelte 5 `$props()` so runtime data is available to the template.

```svelte
<script>
  let { headline = '', image = {} } = $props()
</script>

<h1 data-key="headline">{headline}</h1>

{#if image?.url}
  <img src={image.url} alt={image.alt} data-key="image" />
{/if}

<style>
  h1 {
    font-size: 2rem;
  }
</style>
```

### Static package imports

The CLI bundles public JavaScript modules for both rendering and hydration. These imports work without a site-level `package.json`:

```js
import Hls from 'hls.js'
import PhotoSwipeLightbox from 'https://cdn.jsdelivr.net/npm/photoswipe@5/dist/photoswipe-lightbox.esm.min.js'
import { format } from 'date-fns@4.1.0'
```

Use `onMount` for any code that needs the DOM, including creating a player or lightbox. A module that accesses the DOM as soon as it loads needs a dynamic import instead.

- Primo resolves missing unscoped packages through esm.sh. Use an exact version for scoped packages, such as `@scope/package@1.2.3`. Direct HTTPS package URLs on esm.sh and cdn.jsdelivr.net/npm/ also support major and minor versions. Redirects, query strings and dependencies that still require imports outside their pinned package after CDN bundling are unsupported.
- On first use, Primo records the exact version per CMS, site and package selector under `~/.primo/dependencies/v1/`. It checks cached bundles against their SHA-256 digests before reuse. Use explicit versions in source for consistent builds on different machines or to upgrade a pin. A new machine or an empty cache can resolve a floating import differently.
- Set `PRIMO_DEPENDENCIES_OFFLINE=1` to prevent compiler downloads. A missing package then stops publication. This setting does not affect the browser or the CLI's connection to the CMS.
- Only use packages you trust. The compiler sends package names and paths to the CDN. Each section with remote imports renders in its own time- and memory-limited QuickJS runtime without Node APIs, network access, Intl or a DOM. Other sections continue to render in Node. Published scripts run in the visitor's browser with the page's privileges. The first download trusts the CDN.

### Browser-only libraries

When you publish with the CLI, Primo renders the block to HTML before a browser opens the page. Load libraries that need the DOM or browser media APIs with a literal `import()` inside Svelte's [`onMount`](https://svelte.dev/docs/svelte/lifecycle-hooks#onMount).

Use `package@1.2.3` or `@scope/package@1.2.3`, optionally followed by an exported subpath such as `/lightbox`. Use an exact version, including all three version numbers. The published page loads these modules from `https://esm.sh` in the visitor's browser.

For PhotoSwipe, bind the gallery element and load the lightbox on mount. The core module loads when the visitor opens an image.

```svelte
<script>
  import { onMount } from 'svelte'

  let gallery = $state()

  onMount(() => {
    let disposed = false
    let lightbox
    import('photoswipe@5.4.4/lightbox').then(({ default: PhotoSwipeLightbox }) => {
      if (disposed) return
      lightbox = new PhotoSwipeLightbox({
        gallery,
        children: 'a',
        pswpModule: () => import('photoswipe@5.4.4')
      })
      lightbox.init()
    }).catch(console.error)
    return () => {
      disposed = true
      lightbox?.destroy()
    }
  })
</script>

<svelte:head>
  <link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/photoswipe@5.4.4/dist/photoswipe.css" />
</svelte:head>

<div bind:this={gallery}>
  <a href="/images/example.jpg" data-pswp-width="1200" data-pswp-height="800">
    <img src="/images/example-thumb.jpg" alt="Example photo" />
  </a>
</div>
```

To defer Hls.js until the browser mounts a bound `<video>` element, load `import('hls.js@1.7.5')`, then check `Hls.isSupported()` before creating an instance and attaching it to the video. Call `destroy()` on the instance in the mount cleanup. [Hls.js usage](https://github.com/video-dev/hls.js#using-hlsjs)

#### Direct CDN workaround

If your CLI version predates pinned npm imports, use the same `onMount` pattern with full HTTPS URLs for the JavaScript modules. If an older CLI rejects a top-level CDN import, move the URL into `import()` as well. Use a pinned CDN version so the block keeps loading the same release.

| Module | URL to pass to `import()` |
| --- | --- |
| PhotoSwipe lightbox | `https://cdn.jsdelivr.net/npm/photoswipe@5.4.4/dist/photoswipe-lightbox.esm.min.js` |
| PhotoSwipe core (`pswpModule`) | `https://cdn.jsdelivr.net/npm/photoswipe@5.4.4/dist/photoswipe.esm.min.js` |
| Hls.js | `https://cdn.jsdelivr.net/npm/hls.js@1.7.5/dist/hls.mjs` |

## fields.yaml

A **bare top-level list** of field definitions — no wrapper object.

```yaml
- name: headline
  label: Headline
  type: text
- name: image
  label: Image
  type: image
```

Field IDs (`_id`) are optional. Keep existing `_id` values when editing existing fields, but omit `_id` on new fields.

## content.yaml

`content.yaml` stores block defaults. It supplies the values shown in the block editor sidebar preview, and seeds the initial `content:` when the block is first added to a page. **It's required for every block** — without it, the editor sidebar shows empty/broken previews. If there are no defaults yet, write `{}`.

```yaml
headline: A better way to build
image:
  url: https://example.com/hero.jpg
  alt: Hero image
```

`content.yaml` does not cascade. Once a section exists in `pages/*.yaml`, that section's `content:` is the source of truth. Editing the block's `content.yaml` afterward changes nothing about that section.

## Nested Fields

Use `subfields` for `group` and `repeater` fields.

```yaml
- name: features
  label: Features
  type: repeater
  subfields:
    - name: title
      label: Title
      type: text
    - name: description
      label: Description
      type: text
```

```svelte
{#each features || [] as feature}
  <article>
    <h3 data-key="title">{feature.title}</h3>
    <p data-key="description">{feature.description}</p>
  </article>
{/each}
```
