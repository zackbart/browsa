import { connect } from "node:net";
import { bridge } from "./credentials.ts";

const socket = connect(bridge);
socket.on("error", () => process.exit(1));
if (process.argv[2] === "watch") {
  socket.write("watch\n");
  socket.pipe(process.stdout);
  process.stdout.on("error", () => socket.destroy());
  process.stdin.on("end", () => socket.destroy()).resume();
} else {
  process.stdin.pipe(socket);
}
