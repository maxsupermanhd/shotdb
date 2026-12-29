# shotdb rewrite

Static page that shows the ground tech trees of all nations side by side and colours each
vehicle card by how well a chosen shooter does against it in realistic battles (RB). The shot
simulation is written in Go, built to WebAssembly and runs in Web Workers in the page: one
manager worker reads the game files and runs the queue, and a pool of compute workers fires
the shots.

**This project was fully vibecoded.** An AI wrote all of the code, and the results are not verified against the real game.

## Run

You need two things:

1. The War Thunder game files: the install folder, or an unpacked datamine tree (see below).
2. Go 1.25.6 or newer. The build needs no Node.js and no npm.

The trees, names and battle ratings come from the game files. Only the unit pictures are
loaded from the wiki's static content, which the game files do not give in a format the
page can read. The build never fetches game data. The build uses the network only for the
Go modules, and after this step all is offline:

    go mod download
    ./build.sh                    # builds everything into dist/
    ./serve.sh                    # serves dist/ at https://localhost:8000/  (HOST, PORT to change)

`build.sh` deletes `dist/`, builds `dist/manager.wasm` and `dist/compute.wasm`, copies `wasm_exec.js` from the local
Go (`$(go env GOROOT)/lib/wasm/`) and then runs `go run ./cmd/build`. `cmd/build` uses the
Go API of esbuild (github.com/evanw/esbuild) to bundle and minify `web/src/app.ts` to
`dist/app.js`, `web/src/manager.ts` to `dist/manager.js`, `web/src/compute.ts` to
`dist/compute.js` and `web/style.css`, and it writes
`index.html` with the script path for `app.js`. `-minify=false` keeps the bundles readable.
All paths in `dist/` are relative, so `dist/` works under any subpath.

esbuild only removes the TypeScript types. No build step checks the types. The `tsconfig`
files are there for the editor only.

`cmd/serve` serves `dist/` over HTTPS with a self-signed certificate that it makes at each start.
The browser shows a warning, which you must accept. Use `-dir` to serve another folder. Any
other static server also works. The GitHub Pages workflow runs `build.sh` and publishes
`dist/`.
The game files never go through the server: the page reads them in the browser, from the
folder that you pick.

Open the page, press **Open game folder** in the middle of the page and pick the **War Thunder install folder** (the
one with `aces.vromfs.bin`). The page reads `aces.vromfs.bin`, `char.vromfs.bin`,
`lang.vromfs.bin`, `warthunder.yup` (for the version), the vehicle model packs in
`content/base/res/tanks/*.grp`. Of the packs it reads only the parts it needs.

An **unpacked datamine** tree (as in gszabi99/War-Thunder-Datamine: the folder with
`aces.vromfs.bin_u`, `char.vromfs.bin_u`, and `lang.vromfs.bin_u`) gives the units, trees, armour parts, shells and tables, but it has
no model packs, so there is no geometry and every target
fails with "no content/base/res/tanks here". A datamine tree works only with the packs copied
in at `content/base/res/tanks/`.

### How the page remembers the folder

Chromium browsers use the File System Access API. The page reads only the files above, and
it keeps the folder handle in IndexedDB. On the next visit the page asks the browser for read
access to that folder:

- If the browser gives access, the page opens the folder at once.
- If the browser wants a new consent, the page shows **Reopen <folder>**. Press it to give
  read access again. The browser requires a click for this step.
- If the handle is gone or invalid, the page drops it and shows **Open game folder**.

**Choose another** picks a different folder. **Forget** removes the remembered folder.

Firefox has no `showDirectoryPicker`. There, drag the install folder from the file manager onto the page. The page
shows a large drop area, which lights up while a folder is over the page. The small button **Pick the folder (slow)** also works,
but Firefox then first lists all files of the game and can freeze for a time. The button opens a
folder input (`<input type="file" webkitdirectory>`). The page makes this input only in
browsers that have no `showDirectoryPicker`, so Chromium browsers never use it. Firefox calls
the pick an upload: its dialog has the title "Select Folder to Upload" and the button
"Upload", and then it asks "Are you sure you want to upload all files from …?". Nothing
leaves the computer: the page reads the files in the browser and sends them to no server.
Cancel in either dialog does nothing. From the files of the folder, the page keeps only the files above. Without
`showDirectoryPicker` the page cannot keep access to the folder, so open or drop it on each visit.
The start text names Firefox when the browser is Firefox, and says "this browser" in other
browsers without the API, for example Safari. A datamine tree does
not work this way.

In these browsers, a folder without `aces.vromfs.bin` at its top gives an error, and the data
on the page stays.

Before the first good open, and while no open has given data, the folder controls stand in the
middle of the page: a short text on which folder to pick, the buttons above, and a status line.
The status line shows only news: a load, an error, the access prompt or a failure to remember the
folder. Once the page shows game data, the controls go into the **Game folder** part of
the settings (see [Settings](#settings)). There the page also shows the folder, the source, the
version and the number of vehicles.
Drag-and-drop works at all times. When an open fails and the old data stays, the error shows in
a line under the header, and the cog gets a red mark. **Hide** removes the line and the mark.
When you pick or drop a folder while the page still reads an older one, the page opens only the
newest folder.

Then pick the shooter in the box at the top left, or click a card. The box finds a vehicle by a part of its name and
does not count case, spaces and signs, so `t34` finds the T-34. The list shows the matches, the best first. Enter takes the marked
one, and the up and down keys change the mark. Vehicles with the same name, nation and BR also show "researchable" or "premium",
or the unit id when these are the same too. The page does not pick a shooter
by itself, so no shots run until you pick one. Shots run from the shooter's RB battle rating
outwards, up and down. Hover a card for the details. When the target of that card still waits, it also moves to the
front of the queue, so a free compute worker takes it next. The newest hover goes first. The other targets keep their
order, and a target that runs is not stopped. When the queue is paused, the target waits at the front.

The keyboard works too. Tab goes to one card of the trees, and the arrow keys go to the card next to it. The card with the
focus shows its details, and Enter or Space shoots with it. Tab also goes to each round, and Enter or Space fires only that round.

**Pause**, the outlined button at the left of the progress bar, stops the queue: the compute workers finish the targets that they hold
and take no new one. **Resume** continues from the same place. A new shooter or round starts
its queue at once, also when the queue is paused.

A click on a card or a round, or a change of **Shots** or of a model setting, first asks in a
small bar over the trees when it would stop a queue that has work left (running or paused).
When the settings are open, the bar stands in the settings under **Shots** or under the model
settings: **Run** (or Enter) starts the new queue, **Cancel** (or Escape) keeps the old one and
puts **Shots** and the model back to the settings of that queue. The question names each setting that changes. A change while the bar asks
adds to the question, so that the settings always show what **Run** starts. When you put the settings back, the question goes away. The
results of the stopped queue stay kept (see [Kept results](#kept-results)). The page does not
ask when no queue runs, when the queue is done or stopped, when the kept results hold all
targets of the new choice, or when you pick the shooter in the box at the top. After a change
of shooter, the button **Back to <shooter>** under the box goes back to the shooter before.

The page keeps the last shooter and its round in `localStorage` (`shotdb.shooter`). After a reload, when the game folder is
open, the button **Continue with <shooter>** under the box starts its queue again. The button shows how many of the results are saved.

### Kept results

The page keeps each shot result in IndexedDB (database `shotdb`, stores `results` and
`runs`). When you go back to a shooter, round or **Shots** count of before, the page shows
the kept results at once and runs only the other targets. This is also true after a reload
and for a queue that stopped before its end. The progress text shows how many results are
saved, and the time left at the speed of the newest 60 results. Its tooltip shows the mean time for a target,
which counts only the targets that ran now.

The key of a run holds all that changes a result: the build of the simulation code (a hash
of `manager.wasm`, `compute.wasm` and the GPU ray tracers that `cmd/build` puts in the page as `BUILD_ID`), the
source and the version of the game data, the shooter, the round (-1 for the best of all), the
shot lines a round, the ray tracer and all model settings. A result stays valid for 24 hours after it ran. The page does not use
an older result and runs the target again. Errors are not kept.

When all rounds are fired, a result also holds the views, the score and the shots of each
round (`each`). The same round fired alone gives the same values (the random seed is per
round, target and line), so a forced round also takes its results from the run of all rounds
with the same key. The page never makes a forced result from a run that does not hold that
round. Only the store keeps `each`.

Before each queue, the page deletes the runs whose newest result is older than 24 hours.
Then, while there are more than 40 runs or they take more than about 100 MB, it deletes the
run that it used least recently. A full queue takes about 1.2 MB with one round, and up to
about 11 MB with 11 rounds. These sizes are from before the follow-up shots, which make the
results 12 to 33 % larger (see "Follow-up shots").

**Saved results**, at the right of the line under the header, opens the list of these runs, the newest first. Each
run shows its shooter, its round, the shots, the model settings that differ from the defaults, the ray tracer, the
count of targets, the size and the time of the newest result. **Open** shows the run and simulates the targets that
it does not have. It asks first when this stops a queue. A run of another version of the page or of the game cannot
open, because its key does not match. **Delete** removes one run, and **Delete all** removes all runs after a question.
The remembered game folder and the settings stay. When you delete the run that the page shows, its results stay on
the cards, and the page saves the results that come after that.

The header has two parts. At the left are the brand, the cog, the shooter box, the shooter's
role and BR, and the progress bar. The texts under the box wrap only between their parts. At the right is the panel of rounds. The panel shows the
shooter's guns and each round that the simulation fires: type, calibre (mm), mass (kg), muzzle
speed (m/s), flat penetration at the encounter distance (mm) and filler (g and explosive). Each gun's rounds are
in tables side by side. No text is cut and no round is hidden: names wrap, and the panel has no
scroll bar. For each shooter and window width, the page tries tables of 3 rows up to the most
rounds of one gun, with the panel at the right and with the panel under the shooter box. It
keeps the layout that gives the lowest header. Below a window width of 1000 px the panel is
always under the shooter box, and the button **Show the rounds** opens and closes the tables. The hover box then stands
under the trees, so that it covers no card, and it keeps the last details. A long shooter name makes the box wider. The **best** column
counts the targets on which each round gave the best score (also on kept results). When you hover a card, the panel
marks the round that the card shows. Click a round to fire only that round. Click it again to
fire the best of all rounds.

Hover a round to see its details. They are the values that the simulation uses, at the encounter distance (`sim/detail.go`):

- **Penetration**, flat: the kinetic body, the jet (with its reach, its loss in air and its direction), the explosion, the
  overpressure and the fragments. The explosion value is what splash can go through. The overpressure value is much
  lower: the game's curve stops at 5 mm. An APHE round without `pressureDamage` has no overpressure.
- **Filler and reach**: the filler, its TNT equivalent (`strengthEquivalent`), and the distances of full damage and of no damage.
- **Fuse**: the armour that arms it, the delay, and the proximity fuse if it sees ground vehicles.
- **Flight**: the speeds, the top attack, the impact angle of a missile that dives, the darts, and the time to the next shot.
- **Core breaks**: the plates and the speed that break the core of an APDS or APCR round.

### Views of the trees

The line under the header holds the view of the trees and the nation chips. The view has four
modes: **Vertical**, **Horizontal**, **Compact** and **One nation**. The chip of the shooter's
nation has a yellow ring in each mode. The page keeps the mode and the nation in `localStorage`.
The name of **Vertical** was **All trees** before. A kept mode of `all` gives **Vertical**.

**Vertical** shows the shown nations side by side, with the low ranks at the top. A nation chip
shows or hides that nation.

**Horizontal** turns each nation tree on its side, as the game tree. The nations are bands, one
under the other. In a band, each research line is a row, and the premium rows follow under a
dashed line. The ranks go up from left to right, and a line separates each two ranks. The wheel
scrolls down through the nations. Shift and the wheel, the scrollbar at the bottom of the window,
or a drag with the left mouse button scroll sideways. A drag that starts on a card does not shoot
with that card. A rank ruler stays at the top, and the nation names stay at the left. A nation
chip shows or hides that nation.

All bands use the same rank columns. A rank column is as wide as the widest nation needs at that
rank, so the ranks line up in all bands. In a rank, the rows of the game tree are the x order.
The cards of a folder stand side by side. An x place is as wide as the largest folder at that
place in the nation. With the game data of 2026-11 (10 nations, 1254 cards, 8 ranks), the page
is 6040 px wide and 3194 px high. A rank column is 572 to 860 px wide.

When you pick a shooter, and when you change the mode, each mode scrolls to the shooter's card, unless the card is
in view already. The view does not scroll by itself again until the next shooter, so a new
result does not move it. With `prefers-reduced-motion: reduce` the view jumps with no motion.

**Horizontal** also scrolls sideways to the rank
column of the shooter. The ruler marks that rank in yellow. When the column is wider than the
view, the shooter's card goes to the middle of the view, but the view stays in the column. When
the shooter's nation is hidden, the start of the column comes to the left. With no shooter, the view starts at the left.

**Compact** is the **Vertical** view with each vehicle as a small square tile: the centre of its picture
in the result colour, and the front, side and rear bars in the bottom 4 px. A nation chip shows
or hides that nation. The page sets the tile size so that all shown nations fit the window
width, at most 70 px (the picture height and the bars). The tile size shows at the end of the
line. The trees scroll down. The picture keeps its natural size up to 1.25 times the tile
width. For a smaller tile the page scales the picture down to 1.25 times the tile width, so a
tile always shows at least 80 % of the picture width. Below 8 px the page keeps 8 px tiles and
scrolls sideways. Before this mode, Compact was a toggle of its own. A kept Compact toggle with
the view of all trees gives the Compact mode.

**One nation** shows the tree of one nation, as in **Vertical**, in the middle of the window.
A change to this mode shows the nation of the shooter, or the first nation with no shooter. A new shooter shows its nation. A nation chip shows its nation. The free space at
the left and at the right of the tree shows an arrow and the name of the previous or the next
nation. Click it to change the nation. The wheel over this space scrolls the tree. When this
space is less than 56 px wide, two small arrow buttons after the mode selector do the same. The left and right arrow keys also change the nation. They do not while the
settings are open, while the page asks a question, or while a card, a text box or a list has the focus.
The new tree slides in from the side of its chip or its arrow. With
`prefers-reduced-motion: reduce` the tree changes with no motion.

### Settings

The cog to the left of the shooter box opens the settings. Escape, **Close** or a click outside
the settings closes them. The settings hold **Shots**, **Workers**, **Ray tracer**, the model, what the cards and the hover box
show, and the game folder. The page keeps each setting as below. When the browser refuses to
keep a setting in `localStorage`, the setting holds only until the page closes.

**Shots** sets the number of shot lines that each round fires at
each target: 40, 80, 160, 384 or 768. The default is 160. More lines give a finer result and
take longer (see [What the simulation does](#what-the-simulation-does) and [Speed](#speed)).
The page keeps the choice in `localStorage`. A change starts the queue of the shooter again
with the new count, also when the queue is paused. The results of the old count stay in the
store (see [Kept results](#kept-results)). The forced round stays. A new shooter or a new open
keeps the count.

**Workers** sets the number of compute workers (Web Workers) that
run the shots. One more worker, the manager, reads the game files and runs the queue (see
[Workers](#workers)). The default is half of the CPU threads, at most 8. The page keeps the
choice in `localStorage`. A change takes effect at once. A removed worker stops at once, and
the manager puts its targets back at the front of the queue.

**Ray tracer** sets what traces the fragment and splash rays: **CPU** (the default), **WebGL2** or
**WebGPU** (see [GPU path](#gpu-path-prototype)). The page keeps the choice in `localStorage`
(`shotdb.tracer`). A change starts the queue of the shooter again with new compute workers, as a change
of **Shots** does. When the browser cannot start the choice, the page shows why and the queue stops,
until you pick another ray tracer or press **Use CPU** next to the error. The page never changes to another ray tracer by itself. When a CPU run still needs
more than a minute, the page offers WebGL2 in a line under the header, one time in this browser (`shotdb.offered`).

When a compute worker fails in a shot, that target shows the error. The other targets of the
worker go back in the queue, and a new worker starts. When the WebGPU worker fails, all compute workers start
again and all their targets go back in the queue. This counts as one failure. After 3 new starts in a row with no
good result between, no new worker starts. When no worker is left, the progress bar shows that
the queue stopped. A change of **Workers** starts new ones.

When the manager fails, the page shows the error and the queue stops. The next open starts a
new manager. When an open fails, the manager keeps the data that it had, and its queue goes on.

### Model settings

The **Model** part of the settings changes the rules of the simulation. The defaults give the model
that this README describes. A change starts the queue of the shooter again, as a change of
**Shots** does. The page keeps the settings that differ from the defaults in `localStorage`
(`shotdb.model`). **Defaults** puts all of them back.

| setting | default | what it does |
| --- | --- | --- |
| Distance … m | 500 | The encounter distance, 10 to 5000 m. The impact speed and the penetration of each round follow it. |
| Follow-ups | on | Fires the follow-ups (see [Follow-up shots](#follow-up-shots)). Off: no follow-up runs, and the details and the gain bar show no follow-up gain. |
| in … s | 1.5 | The time after the first shot in which the follow-ups fall, 0 to 10 s. There is always at least one follow-up. |
| Pairs | on | Fires the two-shot pairs. Off: no pair runs. With the follow-ups off, the pairs still start on the gated lines. |
| Loader | aced | Stock: a gun without `autoLoader` takes `loadingTimeMult` (lowest skill over highest skill in `rank.blk`, 1.3) times as long. On a single-shot gun this is each reload, on a magazine gun the magazine reload. |
| Magazine | full | Last round: the first shot fires the last round of each barrel's magazine, so the next shot of that barrel waits for the magazine. Only guns with `bulletsCartridge` over 1 change. |
| Return fire: Check | on | Checks if the target can fire back (see "No return fire"). Off: no check, no third shot. |
| Seat change | empty | The time for a crew member to take the gunner's seat, 0 to 60 s, before the unit's `changeTimeMult`. Empty: the game's value with the best crew, which the box shows in grey (2.4 s). |
| Commander fires | on | A live crew part in `secondGunnerDm` fires the gun when the gunner is dead. Off: only a substitute in the gunner's seat fires it. |
| Drive stops gun | on | A dead turret drive stops the gun for good. Off: the drives do not count. |
| Outside parts count | on | Damage to an exterior fuel tank, or to a sight or a barrel out of the gun and optics groups, makes the line "pen", also when the shell then stops on the armour. Off: such damage makes a pen only when the shell body or jet went through a plate. |

The page does not run a number out of its limits. It shows the limits next to the box, for example "10 to 5000 m", and
puts the old value back when the settings close.

Loader and Magazine change the times of the follow-ups and of the third shot. They have no
effect when Follow-ups and the return fire check are both off, so the page then turns them off.
The window has no effect without the follow-ups. The seat change, the commander and the drives
have no effect without the check.

A feature that is off costs no time. Only **Distance** and **Outside parts count** change the outcomes, the
scores and the card colour. The other settings change only the extra shots. Most lines that
**Outside parts count** changes have their pen from an exterior fuel tank. In a check on the
2.61.0.44 install (M4A2, Leopard 2A6 and M42 on every third unit, 40 lines, 1263 pairs), 843
lines had a pen only from an exterior fuel tank, and 16 only from a sight or a barrel out of the
gun and optics groups.

URL parameters: `view` (`horizontal`, `compact` or `nation`; no `view` or `all` is **Vertical**) and `nation` (the
nation of the one-nation view; a link or a reload keeps it), `nations` (comma list), `speed` (targets that a compute worker holds at once:
one runs and the others wait; 1 to 8, default 2, or 3 with a GPU ray tracer; the manager uses 2 for other values) and
`hover` (unit id to pin a tooltip once the queue is done; the one-nation view changes to the
nation of that unit).

### Command line

    go run ./cmd/shotsim -data <install or datamine> us_m4a2_sherman germ_pzkpfw_vi_ausf_h1_tiger

prints the result JSON that the page shows, with the result of each round in `each`. `-lines` sets the shot lines a round, as **Shots**
does in the page (default 160). The model settings have flags with the same defaults: `-range`, `-follow`,
`-window`, `-pairs`, `-stock`, `-lastround`, `-return`, `-seat` (-1 for the game's value),
`-override`, `-drives` and `-outside`. To turn off a toggle that is on by default, write
`-pairs=false`.

## Layout

- The `.vromfs.bin` containers and the binary BLK files are read with `wtcontent` and `wrpl`
  of github.com/maxsupermanhd/wrpl-inspector. `game/data.go` gives the BLK reader each
  container's name map and a zstd decoder with the container's dictionary, and turns int
  values into float64, as in the datamine's `.blkx` JSON.
- `grp/` reads GRP2 resource packs and the collision resources in them (the compressed
  "v3" format with a quantised tree per node, and the older plain one).
- `geom/` holds the collision nodes and builds a BVH that traces rays through them.
- `dm/` holds the data that the simulation reads: vehicles, damage parts, crew, racks, shells
  and the global tables. It has no loaders.
- `game/` loads units (RB BR and rank from `wpcost.blk`, role from `unittags.blk`, names
  from `units.csv`), damage parts, crew, ammo racks, shells, the damage model tables and the
  collision nodes, from either source, into the `dm` types. `game/shop.go` lays out the trees
  (see below).
- `sim/` is the simulation: `sim.Rounds(tables, shooter, options)` and
  `sim.Simulate(tables, shooter, target, nodes, round, sample, options)`. `sim.Options` holds
  the model settings. It imports only `dm` and `geom`.
- `packet/` encodes what the manager sends to the compute workers (see [Workers](#workers)).
- `cmd/manager` is the manager's wasm. Its doc comment lists the messages of the page.
- `cmd/compute` is the compute workers' wasm: `compute.tables(packet)`,
  `compute.shooter(packet, round, sample, options)` and `compute.simulate(packet, collision)`. `round` -1 fires
  every round and keeps the best. It imports no `game`, BLK or vromfs code. It uses `grp` and
  zstd to parse the collision resource of each target.
- `web/` holds the page sources: `index.html`, `style.css` and `src/`. `src/manager.ts` runs
  the manager's wasm and reads the chosen folder. `src/compute.ts` runs the compute wasm.
  `src/app.ts` starts the page, which draws and passes the user's actions to the manager. Its parts are
  `src/state.ts` (the open data and the shown queue), `src/workers.ts` (the manager and the pool of compute workers),
  `src/queue.ts` (the messages of the manager and the progress), `src/trees.ts` (the cards and the views),
  `src/rounds.ts` (the panel of rounds), `src/tooltips.ts` (the hover box), `src/picker.ts` (the shooter box),
  `src/settings.ts` (the settings and the confirm bar), `src/saved.ts` (the kept results), `src/folder.ts` (the remembered
  folder, and the dropped or picked folder in browsers without the File System Access API) and `src/util.ts`.
  `src/store.ts` keeps the remembered folder
  and the kept results in IndexedDB. `src/types.ts` has the shapes of the JSON and
  of the worker messages. `src/wasm.d.ts`, `src/webgpu.d.ts` and `src/fs-access.d.ts` declare the wasm APIs and
  the parts of WebGPU and of the File System Access API that the TypeScript DOM types do not have.
- `sim/batch.go`, `web/src/gl.ts` and `web/src/rays.glsl` (WebGL2), and `web/src/gpu.ts`,
  `web/src/gpuclient.ts` and `web/src/rays.wgsl` (WebGPU) are the GPU path, and `cmd/gpubench`
  measures it (see [GPU path](#gpu-path-prototype)).
- `cmd/build` bundles `web/` into `dist/` with esbuild.
- `cmd/serve` serves `dist/` as static files over HTTPS.

## Trees and icons

The trees come from `char.vromfs.bin/config/shop.blk`. Each `range` block under
`country_<nation>/army` is one column. The units of a rank fill the rows of their column in
file order. A group block (for example `us_sherman_group`) and a unit with its `slaveUnit`
are one stack of cards. A range where more than half of the units are bought with gold
(`costGold` in `wpcost.blk`), gifts, event prizes, market items or squadron vehicles
(`isClanVehicle`) goes to the premium side. The decoded BLK is a map, so `game` reads the file
order from the BLK block table (or the key order of the `.blkx` JSON). The nation and role
names come from `lang/_common_languages.csv` and `lang/menu.csv`.

The card pictures are `https://static.encyclopedia.warthunder.com/slots/<id>.png`, set as the
image source in the page. The game's own slot icons are DXT5 textures packed with Oodle in
`ui/atlases.vromfs.bin`, which no pure Go code reads. A card without a picture shows no image.
Icons load when a card comes near the view.

Compared with the wiki, the trees show 15 more vehicles: event copies (`*_event`, `*_race`),
the football tanks and a few other vehicles with `showOnlyWhenBought`. The game files have
no flag that tells these from the other `showOnlyWhenBought` vehicles that the wiki shows.

## What the simulation does

Each target is shot on its real collision model at the encounter distance (500 m, see
[Model settings](#model-settings)). For each view the shooter stands
at several bearings from the target's nose, at several elevations (degrees down). Each
bearing and elevation is one shot direction. Each direction lays a 28-cell grid over the
silhouette and keeps n of the cells that hit. **Shots** sets the bearings, the elevations
and n (a missile that climbs and dives has its own elevations, see
[Rocket flight](#rocket-flight)):

| shots | front bearings | side bearings | rear bearings | elevations | n | front, side, rear lines |
| --- | --- | --- | --- | --- | --- | --- |
| 40 | -20, 0, 20 | ±80, ±100 | 160, 180, 200 | 3 | 4 | 12, 16, 12 |
| 80 | -20, 0, 20 | ±80, ±100 | 160, 180, 200 | 0, 6 | 4 | 24, 32, 24 |
| 160 | -20, 0, 20 | ±80, ±100 | 160, 180, 200 | 0, 6 | 8 | 48, 64, 48 |
| 384 | -20 to 20, every 10 | ±80, ±90, ±100 | 160 to 200, every 10 | 0, 3, 6 | 8 | 120, 144, 120 |
| 768 | -20 to 20, every 10 | ±80, ±90, ±100 | 160 to 200, every 10 | 0, 3, 6 | 16 | 240, 288, 240 |

The front and the rear get 30 to 31 % of the lines at each step, the side 38 to 40 %. The
grid cells that hit are put in column order and cut into n equal runs. The direction keeps the
middle cell of each run, so the lines spread across the width of the silhouette. A larger
n puts the lines closer together. 384 and 768 also add the bearings between the old ones and
an elevation of 3 degrees. A direction that hits the vehicle in fewer than n cells keeps all of
them. On the 2.61.0.42 install no target has such a direction, also at 768. Every round of the shooter is fired along every
line and the round with the best score is shown. The random parts (dispersion, ricochet
rolls, fragments, damage effects) use a fixed seed per round, target and line, so a result is
the same every run.

### Rocket flight

`sim/flight.go` flies each rocket and missile to the encounter distance. It uses the thrust stages,
the masses, `CxK` with the game's Mach curve, and `endSpeed` as the most. The result is the speed at
the impact. A rocket that does not come as far as the encounter distance in 150 s is out of range: it hits
nothing, and the page shows "out of range" (the AVRE's petard at 3000 m). A missile that is still in its boost is slower: a LOSAT has 1520 m/s at most, but about 980
m/s at 500 m (997 m/s in a server replay). The mass and the caliber come from the `rocket` block of the weapon file, because
those of the bullet are of the round in its tube (a TOW has 19 kg, its tube round 37 kg). The preset of the jet's fragments
(`cumulativeSecondaryShattersPreset`) also comes from there. This changes only TOW-2B and ADATS.

A missile with a `loftElevation` (Spike LR2, Akeron MP, QN502CDD) climbs and then dives on the
target. The simulation flies this curve with the game's rule. The missile holds the
climb angle until the target is below `loftTargetElevation`, or until the direction to the
target turns faster than `loftTargetOmegaMax`. Then it steers with proportional navigation. The angle at
the impact is the elevation of the shot lines. Each elevation of the **Shots** table is then the angle
at which the launcher sees the target, and the missile hits at a steeper angle. The panel of rounds and
the details show the angle for a target on level ground. For a target at 0 degrees:

| missile | 500 m | 1000 m | 2000 m | 4500 m |
| --- | --- | --- | --- | --- |
| Spike LR2, fixed launcher (KF41) | 4.4 | 4.8 | 5.8 | 15.7 |
| Akeron MP (Jaguar EBRC) | 6.3 | 7.6 | 9.6 | 43.5 |
| QN502CDD (QN506) | 2.5 | 5.7 | 12.0 | 11.9 |

These missiles do not dive steeply at a normal distance: the direction to the target turns
too fast, so the climb ends early. The rule was checked on 151 missile
tracks of server replays from 250 to 2600 m, flown from the launch angle of each track. The median
error of the impact angle is about 0.5 degrees, and of the highest point 2 m.
Two things are not exact:

- **The launch angle.** A launcher that moves starts at its `staticElevation`. A fixed launcher
  (`limits.pitch` of 0 to 0) has its angle in the skeleton of the model, which the page does not read, so
  the missile starts at its `loftElevation`. For most units this changes the impact angle by less
  than 3 degrees.
- **Beyond about 2.5 km** the tracks are often steeper, because the target moved or the lock was lost.

When the target is so near that the missile passes over it, the elevations of the table stay.

### Top attack missiles

TOW-2B, BILL 2 (RB 56 BILL II) and Type 79 fly over the target, and a proximity fuse fires the warhead there. The
simulation takes every missile that has a `losOffset` up and a `proximityFuse` with `detectGroundUnits`:

| missile | above the line of sight | fuse radius | fuse arms after | warhead |
| --- | --- | --- | --- | --- |
| TOW-2B | 2.25 m | 3 m | 30 m | 1 jet down, 100 mm, up to 30 m, 2 mm lost per metre of air |
| BILL 2 | 1 m | 2.5 m | 30 m | 1 jet down, 510 mm, up to 7.5 m, 100 mm lost per metre of air |
| Type 79 | 1 m | 2.5 m | 30 m | no jet: 2.3 kg HE that bursts in the air |

- **Path.** Each shot line is an aim line on the silhouette, moved up by `losOffset`. The missile flies along it.
- **Fuse.** This is the rule of the game client. In each time step the game sweeps a sphere of the fuse radius along
  the path. It takes one contact with the faces that point to the missile: the largest collision node first, then the
  order of the triangles in the model. The fuse fires when the missile is directly over that contact or past it.
  Thus the place of the burst changes from shot to shot.
- **Jet.** `cumulativeDeviationAngle` (90 degrees) turns the jet down from the flight direction. The files give one
  charge for each missile. The real TOW-2B and BILL 2 have two. The jet of a TOW-2B has the damage type
  `explosiveFormedProjectile`, so ERA and composite armour use `explosiveFormedProjectileArmorQuality`. Its fragments
  behind the armour are those of the `efp` preset. A part without that quality counts with its plain armour quality.
- **Direct hit.** A missile that flies low can hit the vehicle before the fuse fires. The jet then also goes down from
  the point of the hit. Nearer than 30 m the fuse is not armed, so only direct hits count.

Three things are not known. The time step of missiles is taken as 1/48 s, the step of server replays (with 1/96 s the scores
change by up to 5 points). The fuse reads only the damage parts of the stock vehicle, not the other
collision nodes. The rules come from the code and the files, and no recorded top attack was compared with them.

### Surface-to-air missiles

A SAM shoots when its gunner steers it (`guidanceType` `saclos`): Starstreak HVM, Pantsir, Osa, Tor, Tunguska,
Roland, VT1, Rapier, RBS 70 and HQ-17. The gunner can hold such a missile on a ground vehicle. The
missiles with an infrared or a radar seeker (Stinger, Type 91, SL-AMRAAM) do not shoot, because the seeker
does not lock on a ground vehicle. The missiles of the Pantsir SM-SV come from its pylon presets (`WeaponPilons`).

- **Fuse.** The proximity fuse of these missiles does not see ground vehicles (`detectGroundUnits` is off
  in `proximityFuse`), so only a direct hit counts. The body goes through the `armorpower` of the file
  (25 to 28 mm for a Pantsir or an Osa). A file with De Marre values (Rapier, 95Ya6M) uses them, with
  `damageMass`, else `warheadMass`, else `mass`. The warhead bursts `fuseDelayDist` (1 m) after the first plate that
  arms the fuse, or in front of a plate that stops the body. Fragments, splash and overpressure are those of any HE warhead.
- **Starstreak.** The missile separates into 3 darts (`strikingPart`) after `separationTime` (0.64 s), about 354
  m from the launcher. In a shorter encounter the whole missile hits, with its own warhead. In a longer
  one, each shot is 3 darts of 0.9 kg, with about 50 mm of penetration and 49 g of filler. The damage of the 3 darts
  adds up. They fly at the corners of a triangle with a random roll. The size of the triangle is not in the game files. It comes from
  server replays: the darts part at about 2.4 m/s up to 2 m between two of them, so about 0.3 m at 500 m. The speed
  of the darts in the simulation is within 4 % of those replays up to 3900 m.

### Damage rules

From the game, as the game does it (formulas from the knowledge bank):

- **Geometry.** The collision nodes of the model (`<part>_dm`), with their triangles and
  flags. A ray gives every part it crosses, with the entry face's real angle. Nodes that a
  stock vehicle does not have (`hideNodes` of modifications) are left out.
- **Armour per part.** `armorThickness` and the class from `DamageParts`, its groups and
  `armor_classes.blk`: quality per mechanism, thickness caps, `armorThrough`, hp, damage
  multipliers, ricochet and spall flags. Plates are thin sheets in the mesh and are charged
  their nominal thickness at the hit angle. Parts flagged solid in the mesh (cast turrets,
  mantlets, composite blocks, engines, breeches) are charged by the chord the ray cuts.
- **Kinetic penetration.** Drag over range, Lanz-Odermatt for long rods, De Marre (with the
  APHE filler modifier) for full calibre rounds, the `armorpower` table for the others. No test
  in this repository checks these against the stat cards. Projectile type defaults
  (`projectile_types/<bulletType>.blk`, for example the slope preset of APCBC) are merged
  under each bullet.
- **Slope and ricochet.** `slope_effect.blk` (rows blended on calibre to armour, the breach
  rule, the cap of 20), `ricochet.blk` per hit, the bounce in the mirror direction with
  `ricochetPenetrationModifier` and 0.3 of the speed, up to two bounces. Penetration
  dispersion of ±2.5 % at each plate.
- **Fuse and filler.** The fuse arms on a plate that costs more than `explodeTreshold` and
  fires after `fuseDelayDist`, or on the face of a plate it cannot go through. The burst
  throws the body's fragments (from `explosiveTypeToShattersParams`: count, pen, damage and
  reach by filler share, in the round's own segments for HE and HEAT), splash on modules in
  reach, and overpressure in closed compartments. An APHE body that keeps its integrity
  (the game's integrity curve) flies on after the burst.
- **HEAT and HESH.** The jet's `armorPower` with the game's start spread, 100 mm lost per
  metre of air (or the round's `airArmorEquivalent`), spall from the jet's preset. HESH acts along the normal.
- **APDS, APCR core breakup** (`breakingArmorThickness`, `breakingScaleByArmor`) and the
  broken core's loss in air gaps.
- **Spall.** Cones from `secondary_shatter_presets.blk` behind each perforated plate, in
  both the residual-penetration and the mass mode, with the game's gates on thin plates and
  overmatch. A cone starts at the exit face of a solid part and at the entry face of a plain
  plate, whose node can be a closed shell. Each fragment's penetration falls off with
  distance and is charged by each part it crosses, except the part that threw it.
- **Damage and kills.** Each part's hp, its `onHit` rules (the strongest rule below the
  damage, gated by `partDamageEffectThreshold`) and `onKill` draws: fires, ammo explosions,
  fuel tank explosions, crew and module kills. The vehicle dies when fewer crew than
  `minCrewCount` (default 2) live, when an internal fuel tank explodes, or when a rack
  goes off as the game's ammo script says. An `expl` on a shells rack whose round has a
  filler is an explosion, which ends the vehicle if the rack has `fatalExplosion`. A `fire`,
  or an `expl` on a charges rack or on a rack whose round has no filler, is an ammo fire,
  which ends the vehicle if the rack has `fatalFire`.
  An exterior tank (group `fuel_tanks_exterior`, fire preset `fuel_exterior`) does not end
  the vehicle.

Approximated, and why:

- **A fatal ammo fire ends the vehicle at once.** The script sends `EventAmmoStowageDoFatalFire`,
  and the game has the death reason "Ammunition load burnt down", but the native handler of
  the event is not decoded, so its delay is not known. The script's test that the round in
  the slot has powder is not made: every round is taken to have it.
- **An exterior fuel tank's explosion** does nothing. The game gives it its own splash
  table (`externalFuelMassToSplashParams` in `damagemodel.blk`, by fuel mass), but the fuel
  mass of each tank is not read here.

- **One ray per shell and fragment.** The game traces a small pattern of rays per shell and
  groups them; here the centre ray stands for the shell. Fragments are traced as at most 8
  rays per cone band or warhead segment, each carrying its share of the count, to keep a pair
  near a second in wasm.
- **The APHE burst** throws its statistical shatters over a full sphere from the burst point,
  as the bank describes the effect but not the exact cone.
- **Splash** reaches a module when the armour on the straight line from the burst to the
  module's centre is less than the splash penetration. Plates on that line cost their
  line-of-sight thickness (nominal / cos, with the class caps), solid parts their chord, and
  modules on the way cost nothing. The game's own visibility test is not known. The
  splash table of `explosive.blk` gives one penetration per filler mass, so the
  penetration does not fall off with distance; only the damage falls off between the inner
  and the outer radius. Each module in reach takes its own damage message and rolls its own
  effects, as for any other hit. Through thin parts (tracks, a lower front plate, a hull
  roof) a large HE round can still reach the racks or the crew of a modern tank, and the
  overpressure rule then acts on the whole compartment.
- **The vehicle is stock and full**: every rack is full, the turret faces forward, no
  modifications are fitted.
- **No shell yaw, no stabilisation loss, no sabot petals, no movement**.
- **ERA and composites** act only through their armour classes (quality per mechanism) and
  their chord; ERA does not burn out after a hit.
- **Some modern models merge several parts into one collision node** in the v3 format; such
  a node takes the part named by the node.
- **Outcome per line**: kill when the vehicle dies; "pen, core broke" when a module inside
  took damage and the core broke; "pen, no kill" when a module inside took damage;
  "ricochet" when the shell bounced and did nothing inside; else "no pen". Score per view:
  `(kills + 0.4 x (pens + core breaks)) / lines`; card score: front 0.5, side 0.3, rear 0.2.
  The result key of "pen, core broke" is `shatter`. It is a core that perforated a plate and
  then broke up, not the game's "shell shattered" message on a shell that did not penetrate.
  Such a shell counts as "no pen" or "ricochet".

## Follow-up shots

After the first shot on each line, the simulation fires more shots. These shots do not change
the outcomes, the scores, the card colour or the choice of the best round. The gain bar on each
card and the hover and pinned details show their effect (see "Colours"). `shotsim` prints them in `follow` of each view, and the round's schedule in
`followUps`, `followSec` and `thirdSec`.

The shooter's schedule comes from the weapon of the round. Each barrel fires at its
`timeOffset`, then each `1 / shotFreq` (the best loader). After `bulletsCartridge` shots, a
barrel waits for the magazine (`reloadTime`). The magazine is full at the first shot. The
follow-ups are the shots in the 1.5 s after the first shot, and at least one: the M4A2 fires one
at 5 s, the M42 fires 6, the ZSU-23-4 fires 85. The [model settings](#model-settings) change the
loader, the magazine and the window, and turn each part below on or off. A guided
round fires no follow-ups, no pairs and no third shot.

1. **Follow-ups.** A first shot that penetrates ("pen, no kill" or "pen, core broke"), damages crew (hp lost) and
   does not kill passes the gate. The follow-ups go along the same line, each with its own
   seed, on the damage state that the shots before left: hp of each part and the dead parts.
   The armour does not change, and a fire that does not kill does nothing. The chain stops at
   the kill. `follow.lines` counts the gated lines, `kills` the lines that a follow-up kills,
   `shots` and `seconds` the sums of the follow-ups and of the time up to each kill.
2. **Pairs.** In one shot direction, each gated line i takes one shot along each other line j
   of that direction that alone does not kill. The shot on j has its own seed and goes on the
   state after i. The order counts: (i, j) and (j, i) are two pairs. `pairs` and `pairKills`
   count them.
3. **No return fire.** After a first shot that does not kill, the target cannot fire its main
   gun when every mount has a dead barrel (unless `brokenBarrelAllowShoot`) or a dead breech,
   or when a turret drive is dead, or when the gunner is dead and no live crew part has the
   override (`secondGunnerDm`). A drive that lists many parts stops when all of its parts on
   the model are dead. The gun stays silent for good, except for a dead gunner with a live
   substitute: then for the seat change time, `gunnerChangeTime` x `changeTimeMult` x the best
   skill multiplier (2.4 s). The simulation does not model repairs. `silenced` counts these
   lines, `third` the lines where the shooter's third shot comes before the window ends, and
   `thirdKills` those that the second or third shot kills.

The extra shots cost time. These are native times, with 8 goroutines on the 2.61.0.42 install
and the queue of 1254 targets. The SPAA rows ran on 4 cores at low priority, before and after
the change under the same limit. "JSON" is the size of all results of the queue, as the store
keeps them:

| shooter | lines | wall before | wall after | JSON before | JSON after |
| --- | --- | --- | --- | --- | --- |
| M4A2 | 40 | 33.8 s | 41.5 s | 4.73 MB | 5.55 MB |
| M4A2 | 160 | 47.6 s | 95.5 s | 4.89 MB | 6.15 MB |
| M4A2 | 768 | 127.7 s | 446.5 s | 5.09 MB | 6.76 MB |
| M42 | 40 | 16.3 s | 23.4 s | 2.88 MB | 3.29 MB |
| M42 | 160 | 27.5 s | 65.6 s | 2.96 MB | 3.55 MB |
| M42 | 768 | 61.9 s | 171.3 s | 3.09 MB | 3.86 MB |
| ZSU-23-4 | 160 | 38.3 s | 119.5 s | 3.75 MB | 4.28 MB |
| M163 | 160 | 35.1 s | 76.3 s | 3.75 MB | 4.22 MB |

The pairs cost the most at many lines: a direction with n lines gives up to n(n-1) pairs. The
85 follow-ups of the ZSU-23-4 stop at the kill, so the cost does not grow as much as the
follow-ups. The simulation sets no cap on the follow-ups.

The details show the third shot only for a round with follow-ups. A dead drive stops only the
aim, so a gun that already points at the shooter can still fire. The simulation does not model
this limit.

## Colours

The card colour is the first-shot score s of the card: `hsl(s x 125, 58 %, 30 %)`, from red at 0
to green at 1. The three strips at the bottom are the scores of front, side and rear.

The gain bar over the strips shows the card score on a scale of 0 to 100 %. The white tick is
the first-shot score. The solid run is the gain from the follow-ups. The dotted run is the gain
from the pairs. A guided round fires no extra shots, so its cards have no bar. With the
follow-ups and the pairs both off, no card has a bar. The line under the header shows the legend, with only
the gains that the model fires. **Score as a number** in the settings also writes the score, 0 to 100, on each card. For each view, with k kills, p pens and core breaks, n lines, g gated lines, f
follow-up kills and r = pair kills / pairs:

- first shot: `(k + 0.4p) / n`, the score as before
- with the follow-ups: `(k + f + 0.4(p - f)) / n`, so each follow-up kill turns a pen into a kill
- with the pairs too: the line above plus `0.6 r (g - f) / n`

A pair starts on a gated line, so r applies only to the gated lines that the follow-ups did not
kill. All three stay in 0 to 1, and each gain is 0 or more: f is at most g, and g is at most p.
The card score of each is front 0.5, side 0.3, rear 0.2, as for the first shot.

The hover box shows the round and a table with one column per view: the shares of kills, of pens that do not kill (with the
core breaks) and of no pens (with the ricochets), and the score. The footer gives the kill share and the score of the card
with the weights above, and the formula.

The D key, or **All values in the hover box** in the settings, adds the rest. These are the gun, the scores with the extra shots,
the count of each outcome, the extra shots and the plates. "Kills after a pen" is follow-up kills / gated
lines, with the mean shots and time to the kill. "Kills by the pair" is pair kills / pairs. "Target cannot fire back" starts with
the lines after which this is so. Under it are the lines with a third shot in
time and the kills in three shots. Each plate shows the first armour met, the mean thickness in
mm and the shots (× N). The page keeps this choice in `localStorage` (`shotdb.details`).

## Workers

The page runs two wasm binaries, each in its own kind of Web Worker.

- **The manager** (`manager.wasm`, one worker) reads all game files: the containers, the BLK
  files, the language files, the trees, the tank packs, and it loads the vehicles. It also
  runs the queue: the order outwards from the shooter's BR, the forced round, the pause, the
  changes of shooter, round and line count, and a queue number that drops the answers of an old queue. It
  gives the targets to the compute workers and collects the results. The page owns the choice
  of shooter, round and line count and sends it in one message. Each new queue waits until
  the page gives the targets that it has kept results for; the manager counts them as done
  and does not run them.
- **The compute workers** (`compute.wasm`) read one part of one file per target, and no other
  file. Each one gets the global tables once per open (28 KB), the shooter and the line count
  once per queue, and
  then one packet per target: the target's damage parts, crew and racks (68 KB on average,
  153 KB at most). With the packet comes a Blob of the target's collision resource in its
  tank pack. The compute worker starts to read the Blob when the target arrives, and it parses
  the collision nodes itself. The manager keeps two targets in each worker: one runs and the
  next waits, so that a worker does not wait for the manager.

The manager sends each packet as a transferable ArrayBuffer over a MessageChannel straight
to the compute worker. The page only makes the channels. A packet takes one copy out of Go,
no copy on the way and one copy into Go. A Blob is only a reference to a part of the file, so
the manager does not read the collision resource. Package `packet` encodes the packets with
encoding/gob, which keeps every float64 exact, also +Inf.

The manager does the work that does not depend on the shooter once per open: the game data,
the packet of the tables and the list of targets. It keeps the last 32 loaded units, the
rounds of each weapon file that it read, and the place of each collision resource that it
found. It keeps no target packets for the next queue: all packets of a queue take 86 MB, and
such a cache stays in wasm memory, which never shrinks.

## Speed

Measured on the 2.61.0.37 install:

- Native, every one of the 1263 ground units as target, no target failed: with the M4A2
  (four rounds) 132 ms a pair on average, 174 ms at the 90th percentile, 279 ms at most;
  with the Leopard 2A6 (four rounds) 225 ms, 308 ms and 636 ms.
- In the page (wasm in a worker, headless Chromium), including reading and parsing each
  target's collision resource: the whole M4A2 queue of 1239 targets took 469 ms a pair on
  average. Modern pairs are the slowest: Leopard 2A6 on modern targets about 1.0 s, M1A2 on
  T-90A 1.1 s; WWII pairs 0.43 to 0.56 s. Wasm runs about 3.4 times slower than native.

The cost is mostly the shot lines (160 a round at the default **Shots**) and the fragment rays
behind each perforation. A compute worker builds the mesh, the BVH and the lines of each target, and
keeps them only while it fires at it. A queue fires at each target once.

In the page with the manager and the compute workers, on the 2.61.0.42 install (headless
Chromium, a Ryzen 7 3700X with 8 cores and 16 threads, the queue of 1254 targets). The time
of a pair counts the decode of the packet and the parse of the collision resource in the
compute worker, and not the load of the target in the manager. "Idle" is the share of the
time that a compute worker waits for a target.

| shooter | compute workers | wall time | ms a pair | idle | manager busy |
| --- | --- | --- | --- | --- | --- |
| M4A2 | 4 | 157 s | 498 ms | 0 % | 9 % |
| M4A2 | 8 | 83 s | 523 ms | 0 % | 22 % |
| M4A2 | 16 | 70 s | 872 ms | 0 % | 46 % |
| BT-5 | 4 | 118 s | 372 ms | 0 % | 12 % |
| BT-5 | 8 | 63 s | 398 ms | 0 % | 27 % |
| BT-5 | 16 | 52 s | 653 ms | 0 % | 59 % |

For each **Shots** step, the M4A2 queue with 8 compute workers (on the same machine and
install). "Memory" is the wasm memory of the manager and of all compute workers at the end of
the queue:

| shots | shots in the queue | wall time | ms a pair | memory | one compute worker |
| --- | --- | --- | --- | --- | --- |
| 40 | 200 640 | 41 s | 255 ms | 467 MB | 29 to 36 MB |
| 160 | 802 560 | 83 s | 523 ms | 463 MB | 29 to 34 MB |
| 768 | 3 852 288 | 279 s | 1764 ms | 490 MB | 33 to 38 MB |

The time does not grow as fast as the lines, as each pair also reads and parses the collision
resource and builds the mesh, the BVH and the grids. The manager took 211 MB at each step; now it takes 117 MB.

The manager prepares a target in 11 ms with 4 compute workers and in 25 ms with 16, as the
threads are busier: it loads the unit, finds the collision resource and encodes the packet.
At 16 workers, each pair takes 1.7 times as long as at 8. The machine has 8 cores, so two
workers share each core, and 16 workers give only 1.2 times the speed of 8.

Before, the manager also read and parsed each collision resource and put the nodes in the
packet. It then took 28 ms for a target with 4 workers and 45 ms with 16. With
the BT-5 and 16 workers it was busy 99 % of the time, the compute workers waited 18 % of the
time, and the queue took 57 s.

## GPU path (prototype)

With **Ray tracer** on **WebGL2** in the [settings](#settings), the page traces the fragment and
splash rays on the GPU. This works in Firefox with its default settings. **WebGPU** does the same
work with WebGPU. Firefox can have WebGPU off: set `dom.webgpu.enabled` to true in `about:config` and reload
the page. The CPU path stays the default. There is no silent fallback: when the GPU path does not start, the
compute workers fail and the page shows the error. The page keeps the results of each path apart.

These rays draw no random numbers, and their results only become damage messages. So a compute
worker does this for each target:

1. The CPU runs the first shots of all rounds and records their fragment and splash rays. It
   still traces the shot lines and the ricochets.
2. A shader (`web/src/rays.glsl`, or `web/src/rays.wgsl` for WebGPU) traces all recorded rays in one pass.
3. The CPU builds the damage messages in the order of the CPU path and applies them.
4. The same three steps run for the follow-ups and the pairs. The first pass tells which lines
   need them. The follow-ups after a kill in the same batch are wasted.

The shots go in batches: a batch ends at 131 072 rays or 8192 shots, and the next batch starts at the
first shot that is still needed. Before, one batch held all rounds. A fast gun has over 100 follow-ups
a line, so such a batch took up to 900 MB in each compute worker.

A ray with more than 64 crossings, or more than 4 damaged modules (16 with WebGPU), goes back to
the CPU: with WebGL2 these were 256 of 10.4 million rays. A worker has two targets in progress,
so that it does not wait for the GPU.

    ./build.sh
    go run ./cmd/gpubench -data <install> -step 10 -runs cpu:8,cpu:16,webgl:8,webgl:16

starts a headless Firefox with a temporary profile, fires at every tenth unit and prints the times
and the differences of the results.

Measured in headless Firefox 162 with default settings, on a Ryzen 7 3700X (8 cores, 16 threads)
and an RTX 4060 Ti, 160 lines, 128 targets, ms of wall time a target:

| shooter | CPU, 8 workers | CPU, 16 | WebGL2, 8 workers | WebGL2, 16 |
| --- | --- | --- | --- | --- |
| M4A2 | 112 | 95 | 21 | 17 |
| Leopard 2A6 | 170 | 136 | 23 | 19 |

The times count the upload, the readback and the parse of the collision resource. They do not
count the manager. The shader uses single precision, so the results are not always the same. In
these runs 1 of 163 840 first shots had another outcome, and 1 of 1024 round scores differed, by
0.0025.

WebGPU gives the same speed and results, but in Firefox 162 on Linux it is off
(`dom.webgpu.enabled`), and it can fail with "Not enough memory left" on an NVIDIA card with no
resizable BAR:

- The CPU can write directly only to a heap of 246 MiB. Before each allocation there, wgpu asks the
  driver for the use and the budget of the heap, and it stops at 95 %. The driver gives the use of all
  programs and, as the budget, only what is left. So wgpu counts the use twice and stops at
  120 MiB.
- Each device takes about 5 MiB of the heap, and wgpu copies every upload through it. So one worker
  (`web/src/gpu.ts`) owns the only device and traces for all compute workers, and it keeps less than
  1 MiB of uploads in flight. Then the GPU path takes 5 MiB in total, for 1 or 16 compute workers.
- It works while the other programs use up to 114 MiB of the heap, and it fails from 115 MiB. The
  desktop alone can take more. WebGL2 has no such check.

Firefox also looks for finished GPU work only every 100 ms, or on a submit. So the WebGPU worker
sends empty submits while it waits, each after the answer to the one before.

## Memory

Wasm memory never shrinks, so the peak sets the size of each worker. Measured in headless Firefox 162
on the 2.63.0.47 install, as the most memory of the tab's process:

| queue | ray tracer | compute workers | before | now |
| --- | --- | --- | --- | --- |
| Leopard 2A6, 160 lines | CPU | 8 | 998 MB | 680 MB |
| Leopard 2A6, 160 lines | WebGL2 | 8 | 2378 MB | 862 MB |
| Leopard 2A6, 768 lines | WebGL2 | 2 | 1610 MB | 577 MB |
| Leopard 2A6, 768 lines | WebGL2 | 8 | 4167 MB | 1050 MB |
| Leopard 2A6, 768 lines | WebGL2 | 16 | not measured | 1620 MB |
| ZSU-23-4, 768 lines | WebGL2 | 4 | 5224 MB | 735 MB |
| ZSU-23-4, 768 lines | WebGL2 | 8 | 7885 MB | 1043 MB |
| ZSU-23-4, 768 lines | WebGL2 | 16 | not measured | 1563 MB |

The rows with 768 lines are the first 150 to 200 targets. The page and the manager take about 430 MB of this, with
117 MB of wasm memory in the manager. Each compute worker adds about 35 MB on the CPU and about 75 MB with WebGL2 at
768 lines.
WebGL2 also keeps textures in the main process of Firefox: 250 MB with 8 workers at 768 lines, before up to 2.6 GB.

These rules keep it low:

- A batch of rays has a limit (see [GPU path](#gpu-path-prototype)), and the next target uses its buffers again.
- The compute workers free each array buffer as soon as they have read it. Without this, the buffers stay until the
  garbage collectors of Go and then of the browser run.
- The page compiles `compute.wasm` one time and gives the module to all workers.
- The containers unpack one at a time. Of `char.vromfs.bin/config/wpcost.blk` the manager parses only the values
  right in each unit, as the whole tree takes over 100 MB.
- The garbage collector of the compute workers runs at a growth of 50 %, not 100 %.

After `open` the manager keeps about 25 MB of game data: the name maps, the `lang`
names and the files of `aces.vromfs.bin` that the simulation reads. A compute worker keeps the
tables, the shooter, and the packet, the collision resource, the mesh and the BVH of the
targets that it fires at: one on the CPU path, two on the GPU path.
`compute.wasm` is 6.2 MB, `manager.wasm` 7.0 MB.

## Checks

    go vet ./... && GOOS=js GOARCH=wasm go vet ./...
    go test ./...

## License

Unlicense (public domain). See `LICENSE`.
