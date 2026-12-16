import { connect } from "node:net";
import { bridge } from "./credentials.ts";

const socket = connect(process.env.BROWSA_SECRET_SOCKET || bridge);
socket.on("error", () => process.exit(1));
if (process.argv[2] === "watch") {
  socket.write("watch\n");
  socket.pipe(process.stdout);
  process.stdout.on("error", () => socket.destroy());
  process.stdin.on("end", () => socket.destroy()).resume();
  socket.on("close", () => process.exit(0));
} else {
  process.stdin.pipe(socket);
}
