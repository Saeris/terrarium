/** How long a hook that makes an account may take: a second or so on a machine with nothing else to do, and far longer on a busy one. */
export const STARTING = 60_000;

const json = async (response) => {
  if (!response.ok) {
    throw new Error(
      `${response.url} answered ${response.status}: ${await response.text()}`
    );
  }

  return response.json();
};

export const get = async (url) => json(await fetch(url));

export const post = async (url, body, token) =>
  json(
    await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token && { authorization: `Bearer ${token}` })
      },
      body: JSON.stringify(body)
    })
  );

/** An account in the sandbox `terrarium run` started, made through its control API and signed in at its PDS. */
export const signedIn = async (name, engine) => {
  const account = await post(`${process.env.TERRARIUM_URL}/accounts`, {
    name,
    engine
  });
  const { accessJwt } = await post(
    `${account.endpoint}/xrpc/com.atproto.server.createSession`,
    { identifier: account.handle, password: account.password }
  );

  return { ...account, accessJwt };
};

/** Write a note as the account; gives its `at://` address. */
export const writeNote = async (account, text) => {
  const { uri } = await post(
    `${account.endpoint}/xrpc/com.atproto.repo.createRecord`,
    {
      repo: account.did,
      collection: "com.example.note",
      record: { $type: "com.example.note", text }
    },
    account.accessJwt
  );

  return uri;
};
