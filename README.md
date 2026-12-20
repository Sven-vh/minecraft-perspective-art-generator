<p align="center">
  <a href="https://sven-vh.github.io/minecraft-perspective-art-generator/"><img src="docs/banner.jpg" alt="The GitHub logo as perspective art in a Minecraft world: a cloud of blocks that only lines up from one spot" width="100%"></a>
</p>

<h1 align="center">Perspective Art Generator for Minecraft</h1>

<p align="center">
  Turn any picture into a jumble of blocks that snaps into your picture from one spot.<br>
  Free, in your browser, no sign-up.
</p>

<p align="center">
  <a href="https://sven-vh.github.io/minecraft-perspective-art-generator/"><img src="https://img.shields.io/badge/Open_the_generator-ff4f1f?style=for-the-badge" alt="Open the generator" height="40"></a>
  <br>
  <a href="https://sven-vh.github.io/minecraft-perspective-art-generator/">sven-vh.github.io/minecraft-perspective-art-generator</a>
</p>

## What it does

Pick a picture, choose where you'll stand and where you'll look, and the generator spreads the picture out over blocks at all kinds of distances. From everywhere else it's a random cloud. From that one spot, everything lines up.

<p align="center"><img src="public/og.png" alt="Left: the blocks seen from the side, a loose cloud. Right: the same blocks from the viewing spot, a koi fish" width="100%"></p>

## Features

- **Step by step**: first-timers get a short guided setup (picture, direction, style, game). The editor has every setting, each with a **?** that explains it.
- **Your own picture** (PNG with transparency works best), the samples, or text.
- **360° panoramas**: an `.hdr` or a 2:1 picture wraps all the way around you.
- **Styles**: Dust cloud, Shattered, Layers, Wave, Relief, Floor (3D street art), Room corner and Billboard.
- **Copy your direction from Minecraft**: press F3+C in game and paste it. It takes your direction and position. It can round to the nearest block or use exactly where you stood.
- **3D preview**: orbit, look from the spot, fly around, and play the Reveal (or record it as a video).
- **Real textures** in the preview if you load your Minecraft `.jar` or a resource pack. It stays on your computer.
- **Export** to a datapack (vanilla, one command, optionally animated), WorldEdit `.schem`, Litematica `.litematic`, structure `.nbt`, `.mcfunction`, or a material list. Works with Minecraft 1.16.5 up to 26.4 (it picks the newest by default). A build too big for one `.schem` or `.litematic` comes in parts that line up.
- **Save straight into a folder** (Chrome and Edge), or as normal downloads.

Everything runs in your browser. Your pictures aren't uploaded anywhere.

## Quick start

1. In Minecraft, stand where the viewer should stand, look at where the art should be, and press **F3+C**.
2. Open the [generator](https://sven-vh.github.io/minecraft-perspective-art-generator/) and follow the guided setup: pick a picture, paste your direction (Ctrl+V), choose a style.
3. Click **Export to Minecraft**, pick **Datapack**, download it and put it in your world's `datapacks` folder.
4. In game, run `/reload`, stand in that block and run `/function perspective:<name>`.
5. Set the same FOV, FOV Effects to 0% and press F1. That's the trick.

## Run it yourself

You need [Node.js](https://nodejs.org) (LTS).

```sh
npm install
npm start       # builds it and opens http://localhost:4731/
npm run dev     # dev server with hot reload
npm test        # generator and export checks
```

On Windows you can also just double-click `run.bat`. Running it locally can save exports into any folder, including the default `.minecraft` in AppData, which browsers aren't allowed to open.

## Credits

- Sample panorama: [Venice Sunset](https://polyhaven.com/a/venice_sunset) by Greg Zaal, [Poly Haven](https://polyhaven.com), CC0.
- Built with [three.js](https://threejs.org) and [fflate](https://github.com/101arrowz/fflate). Fonts: Inter and Space Grotesk (SIL Open Font License) via [Fontsource](https://fontsource.org).

Not an official Minecraft product. Not approved by or associated with Mojang or Microsoft.

Made with a lot of help from an AI assistant (Claude).
