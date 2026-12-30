import { initTui, resize, shutdown } from "./lifecycle";
import { logLeft, logRight, updateLeft, enableLeftLogFile, disableLeftLogFile } from "./io";
import { render as tuiRender } from "./render";
import { initBorders, startRainbowBorder } from "./border";
import {
  setFooterInfo,
  setHeaderInfo,
  setTitle,
  isExitRequested,
  requestExit,
  getExitReason,
} from "./state";

export const tui = {
  init() {
    process.on("SIGINT", interrupt);
    process.on("SIGTERM", terminate);
    initTui();
  },
  logLeft,
  logRight,
  updateLeft,
  enableDebugLogFile: enableLeftLogFile,
  disableDebugLogFile: disableLeftLogFile,
  setHeaderInfo,
  setFooterInfo,
  setTitle,
  isExitRequested,
  requestExit,
  getExitReason,
  resize,
  render: tuiRender,
  shutdown() {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
    shutdown();
  },
  initBorders,
  startRainbowBorder,
};

const interrupt = () => requestExit("SIGINT");
const terminate = () => requestExit("SIGTERM");
process.on("exit", shutdown);
