import { fileURLToPath } from 'node:url';
import { createApp } from '../server/index.mjs';
import { createBimReview, enrollBimReviewer } from '../server/bim-review.mjs';

const directory = fileURLToPath(new URL('../output/bim-review/', import.meta.url));
const [command, name, verification] = process.argv.slice(2);

if (command === 'enroll-reviewer') {
  try {
    const code = await enrollBimReviewer(directory, name, verification);
    console.log(`Reviewer access code for ${name}: ${code}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
} else {
  const { server, host, port } = createApp({ env: { HOST: '127.0.0.1', PORT: '4328', CLASSROOM_LOCAL: '1' }, bimReview: createBimReview({ directory }) });
  server.listen(port, host, () => {
    console.log(`BIM lookup: http://${host}:${port}/bim-lookup.html`);
    console.log(`BIM review: http://${host}:${port}/bim-review.html`);
  });
}
