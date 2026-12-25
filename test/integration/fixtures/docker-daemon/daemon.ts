import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";

interface Image {
  readonly id: string;
  readonly parent: string | undefined;
  readonly tags: Set<string>;
  readonly labels: Readonly<Record<string, string>>;
  readonly volumes: Readonly<Record<string, object>> | undefined;
  /** The artifact marker NiceEval writes into a container and expects in its snapshot. */
  readonly marker: string | undefined;
}

/**
 * The image and container rules of a Docker daemon that snapshots depend on, behind its real HTTP API:
 * untagging keeps layers other images need, and removing the last tag of an image a container uses is refused.
 */
export async function startDockerDaemon() {
  // A Unix socket path is limited to about 100 bytes, which the default temporary directory can exceed.
  const directory = await mkdtemp("/tmp/niceeval-docker-");
  const socketPath = join(directory, "d.sock");
  const images = new Map<string, Image>();
  const containers = new Map<string, { readonly image: string; readonly files: string; marker: string | undefined }>();
  const registry = new Set<string>();
  const requests: string[] = [];
  let unavailable = false;
  let count = 0;

  const imageId = (seed: string) => `sha256:${createHash("sha256").update(seed).digest("hex")}`;
  const addImage = (input: Partial<Omit<Image, "id" | "tags">> & { readonly tag?: string }) => {
    const id = imageId(`${++count}`);
    images.set(id, {
      id,
      parent: input.parent,
      tags: new Set(input.tag === undefined ? [] : [input.tag]),
      labels: input.labels ?? {},
      volumes: input.volumes,
      marker: input.marker,
    });
    return id;
  };
  const findImage = (reference: string) =>
    images.get(reference) ?? [...images.values()].find((image) => image.tags.has(reference));
  const ancestors = (id: string | undefined): readonly string[] =>
    id === undefined ? [] : [id, ...ancestors(images.get(id)?.parent)];
  const collect = (id: string | undefined) => {
    const image = id === undefined ? undefined : images.get(id);
    if (image === undefined || image.tags.size > 0) return;
    if ([...images.values()].some((other) => other.parent === image.id)) return;
    if ([...containers.values()].some((container) => container.image === image.id)) return;
    images.delete(image.id);
    collect(image.parent);
  };

  const handle = (request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? "/", "http://docker");
    const path = decodeURIComponent(url.pathname);
    const send = (status: number, body?: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(body === undefined ? undefined : JSON.stringify(body));
    };
    requests.push(`${request.method} ${path}`);
    request.resume();
    if (unavailable) return send(500, { message: "daemon unavailable" });

    if (request.method === "POST" && path === "/images/create") {
      const name = url.searchParams.get("fromImage")!;
      const tag = url.searchParams.get("tag");
      const reference = tag ? `${name}:${tag}` : name;
      if (!registry.has(reference)) return send(404, { message: "not found" });
      if (findImage(reference) === undefined) addImage({ tag: reference });
      return send(200, { status: "Download complete" });
    }
    if (request.method === "POST" && path === "/commit") {
      const container = containers.get(url.searchParams.get("container")!);
      if (container === undefined) return send(404, { message: "no such container" });
      if (url.searchParams.get("pause") !== "true") return send(400, { message: "commit must pause the container" });
      const changes = url.searchParams.getAll("changes").flatMap((change) => change.split("\n"));
      const labels = Object.fromEntries(
        changes.map((change) => {
          const match = /^LABEL ([^=]+)=(.*)$/u.exec(change)!;
          return [match[1]!, JSON.parse(match[2]!) as string];
        }),
      );
      const tag = `${url.searchParams.get("repo")}:${url.searchParams.get("tag")}`;
      return send(201, { Id: addImage({ parent: container.image, labels, tag, marker: container.marker }) });
    }
    if (request.method === "GET" && path === "/containers/json") {
      const filters = JSON.parse(url.searchParams.get("filters") ?? "{}") as { readonly ancestor?: readonly string[] };
      const matching = [...containers].filter(([, { image }]) =>
        (filters.ancestor ?? []).some((id) => ancestors(image).includes(id)),
      );
      return send(200, matching.map(([Id, { image }]) => ({ Id, ImageID: image })));
    }
    const imageRoute = /^\/images\/(.+?)(\/json)?$/u.exec(path);
    if (imageRoute !== null) {
      const image = findImage(imageRoute[1]!);
      if (image === undefined) return send(404, { message: "no such image" });
      if (request.method === "GET")
        return send(200, {
          Id: image.id,
          RepoTags: [...image.tags],
          Config: { Labels: image.labels, Volumes: image.volumes ?? null },
        });
      const used = [...containers.values()].some((container) => container.image === image.id);
      if (used && image.tags.size === 1) return send(409, { message: "container is using its referenced image" });
      image.tags.delete(imageRoute[1]!);
      collect(image.id);
      return send(200, []);
    }
    const containerRoute = /^\/containers\/([^/]+)\/(json|export)$/u.exec(path);
    if (containerRoute !== null) {
      const container = containers.get(containerRoute[1]!);
      if (container === undefined) return send(404, { message: "no such container" });
      if (containerRoute[2] === "json") return send(200, { Id: containerRoute[1], Config: { Env: ["PATH=/bin"] } });
      response.writeHead(200, { "content-type": "application/x-tar" });
      // Small writes put a value across several chunks.
      const bytes = Buffer.from(container.files);
      for (let offset = 0; offset < bytes.length; offset += 7) response.write(bytes.subarray(offset, offset + 7));
      return response.end();
    }
    return send(501, { message: `unexpected ${request.method} ${path}` });
  };
  const server = createServer(handle);
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));

  return {
    host: `unix://${socketPath}`,
    images,
    containers,
    requests,
    addImage,
    publishToRegistry: (reference: string) => registry.add(reference),
    run(image: string, files = "") {
      const id = `container${++count}`;
      const source = findImage(image)!;
      containers.set(id, { image: source.id, files, marker: source.marker });
      return id;
    },
    remove(container: string) {
      const image = containers.get(container)?.image;
      containers.delete(container);
      collect(image);
    },
    setUnavailable(value: boolean) {
      unavailable = value;
    },
    async stop() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await rm(directory, { recursive: true, force: true });
    },
  };
}
