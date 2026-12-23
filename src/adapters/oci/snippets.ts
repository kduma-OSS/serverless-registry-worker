/**
 * How to pull from the registry with the common clients. They know only the host of a registry,
 * so a public registry under `/public` has no configuration: only one on a host of its own.
 */

import { PUBLIC_PREFIX, type Snippet, type VersionPin } from "../types";

const GROUP = "Client";

/** `<host>` of the references clients pull by; `null` where no client can pull anonymously. */
function hostOf(baseUrl: string, anonymous: boolean, publicPrefix: string): string | null {
  return anonymous && publicPrefix !== "" ? null : new URL(baseUrl).host;
}

function terminal(variant: string, title: string, description: string, lines: string[]): Snippet {
  return {
    title,
    description,
    group: GROUP,
    variant,
    filename: "terminal",
    language: "shell",
    body: `${lines.join("\n")}\n`,
  };
}

/** The commands that pull, without any sign-in. */
function publicConfig(repository: string): Snippet[] {
  return [
    terminal("Docker", "Pull with Docker", "Pull an image by a version or a tag.", [
      `docker pull ${repository}:<tag>`,
    ]),
    terminal("Podman", "Pull with Podman", "Pull an image by a version or a tag.", [
      `podman pull ${repository}:<tag>`,
    ]),
    terminal("Helm", "Pull with Helm", "Pull a chart stored as an OCI artifact.", [
      `helm pull oci://${repository} --version <version>`,
    ]),
    terminal("ORAS", "Pull with ORAS", "Download the files of an OCI artifact.", [
      `oras pull ${repository}:<tag>`,
    ]),
  ];
}

export function clientConfig(
  baseUrl: string,
  token: string | null,
  packages: string[],
  publicPrefix: string = PUBLIC_PREFIX,
): Snippet[] {
  const host = hostOf(baseUrl, token === null, publicPrefix);
  if (host === null) return [];
  const repository = `${host}/${[...packages].sort()[0] ?? "acme/api"}`;
  if (token === null) return publicConfig(repository);
  const colon = token.indexOf(":");
  const login = token.slice(0, colon);
  const secret = token.slice(colon + 1);
  const signIn = (command: string) =>
    `printf '%s' '${secret}' | ${command} ${host} --username ${login} --password-stdin`;
  return [
    terminal("Docker", "Pull with Docker", "Sign in once, then pull by a version or a tag.", [
      signIn("docker login"),
      `docker pull ${repository}:<tag>`,
    ]),
    terminal("Podman", "Pull with Podman", "Sign in once, then pull by a version or a tag.", [
      signIn("podman login"),
      `podman pull ${repository}:<tag>`,
    ]),
    terminal("Kubernetes", "Pull from Kubernetes", "Create a pull secret and name it in the pod.", [
      `kubectl create secret docker-registry sreg --docker-server=${host} \\`,
      `  --docker-username=${login} --docker-password='${secret}'`,
      `# In the pod: "imagePullSecrets": [{ "name": "sreg" }]`,
      `# and as the image: ${repository}:<tag>`,
    ]),
    terminal("Helm", "Pull with Helm", "Sign in once, then pull a chart stored as an artifact.", [
      signIn("helm registry login"),
      `helm pull oci://${repository} --version <version>`,
    ]),
    terminal("ORAS", "Pull with ORAS", "Sign in once, then download the files of an artifact.", [
      signIn("oras login"),
      `oras pull ${repository}:<tag>`,
    ]),
    terminal(
      "Environment variables",
      "Sign in with the token from the environment",
      "Take the token from the environment, e.g. a CI secret.",
      [
        `export REGISTRY_TOKEN=${token}`,
        `printf '%s' "\${REGISTRY_TOKEN#*:}" | docker login ${host} \\`,
        `  --username "\${REGISTRY_TOKEN%%:*}" --password-stdin`,
      ],
    ),
  ];
}

/**
 * How to get one version, by what it is. A yanked version is no longer found by its name, only by
 * its digest, and an untagged one or a referrer never had a name to pull by.
 */
export function versionSnippets(
  baseUrl: string,
  name: string,
  version: string,
  anonymous = false,
  publicPrefix: string = PUBLIC_PREFIX,
  pin?: VersionPin,
): Snippet[] {
  const host = hostOf(baseUrl, anonymous, publicPrefix);
  if (host === null) return [];
  const repository = `${host}/${name}`;
  const command = (title: string, description: string, line: string): Snippet => ({
    title,
    description,
    filename: "terminal",
    language: "shell",
    body: `${line}\n`,
  });
  const byName = "Pull this version";
  const byNameText = "Pull the version by its name.";
  if (pin === undefined) {
    return [command(byName, byNameText, `docker pull ${repository}:${version}`)];
  }
  const exact = `${repository}@${pin.digest}`;
  if (pin.kind === "referrer") {
    return [
      command(
        "Show the manifest",
        "Print the manifest of this artifact with ORAS; its files are listed above.",
        `oras manifest fetch --pretty ${exact}`,
      ),
    ];
  }
  const byDigest = (line: string) =>
    command(
      "Pull by digest",
      "Pull exactly this content, even after the version is yanked.",
      `${line}${exact}`,
    );
  const named = pin.kind === "image" && !pin.yanked;
  if (pin.content === "chart") {
    // Helm writes the "+" of a chart version as "_" in a tag.
    const chart = version.replaceAll("_", "+");
    const pull = `helm pull oci://${repository} --version ${chart}`;
    return [...(named ? [command(byName, byNameText, pull)] : []), byDigest("helm pull oci://")];
  }
  const pull = pin.content === "image" ? "docker pull " : "oras pull ";
  return [
    ...(named ? [command(byName, byNameText, `${pull}${repository}:${version}`)] : []),
    byDigest(pull),
    command(
      "Verify the signature",
      "Check a signature made with cosign and a key pair; cosign uses the sign-in of Docker.",
      `cosign verify --key cosign.pub ${exact}`,
    ),
  ];
}
