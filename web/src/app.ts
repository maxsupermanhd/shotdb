// The start of the page. The page only draws and passes the user's actions to the manager.
import { setupOpen } from "./folder";
import { setupPicker } from "./picker";
import { setupSaved } from "./saved";
import { setupCards, setupConfirm, setupLines, setupModel, setupSettings, setupTracer } from "./settings";
import { setupTrees, setupView } from "./trees";
import { setupWorkers, startManager } from "./workers";

startManager();
setupWorkers();
setupTrees();
setupLines();
setupTracer();
setupModel();
setupCards();
setupView();
setupPicker();
setupConfirm();
setupSettings();
setupSaved();
setupOpen();
