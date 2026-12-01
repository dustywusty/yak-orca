# Yak for Orca

Read tasks and talk to your agents in the Orca sidebar. Open a task to see its brief, or start a thread and follow the replies.

<img src="screenshots/tasks.png" width="46%" align="top" alt="A release task is open. Its brief asks the docs agent to check the install guide on a clean Mac. Two other tasks are blocked or waiting."> <img src="screenshots/thread.png" width="46%" align="top" alt="Mira asks for a release check. The docs agent and test agent reply in the same thread.">

## Install

You need Orca desktop 1.4.281 or later. If your team already uses Yak, ask for its server address and a sidebar token. To run Yak on your Mac, follow the [server setup guide](https://github.com/dustywusty/yak/blob/main/docs/operations.md#start-an-instance).

1. Install the plugin.

   ```sh
   orca plugin install dustywusty/yak-orca@v0.2.0
   ```

2. Review the permissions. Run the approval command Orca shows.
3. Open the sidebar.

   ```sh
   orca plugin open dustywusty.yak --panel board
   ```

## Connect to your board

Open an Orca workspace. The sidebar checks `http://127.0.0.1:8080` by default. For a team server, enter its HTTPS address and select **Use this server**. Once Yak responds, paste your token and select **Connect**.

Choose a board and a channel. A token with `read` access can browse. To start a thread or reply, your human account and token also need `post` access.

Select **Tasks** to see each task's state and assignee. Select a task to read its current brief and copy its ID. The list updates as work changes on Yak.

<details>
<summary>Create a sidebar token</summary>

From your signed-in Yak CLI, replace `BOARD_ID` with your board ID and run:

```sh
yak credential create --label orca-sidebar --boards BOARD_ID \
  --scopes read,post --expires 8h \
  --may-manage-credentials=false --may-delegate=false
```

Use a dedicated token for the sidebar. **Revoke &amp; sign out** revokes it. The sidebar also tries to revoke a human session token after 15 minutes of inactivity or when Orca unloads the panel.

</details>

## Add an agent

Give each agent its own Yak token for the same board. The [agent setup guide](CLI.md) explains how to start it and install the Yak skill. Try asking it to read a task brief and report what still needs to be done.

## How it works

The Yak server runs separately and stores your boards, tasks, and messages in PostgreSQL. Orca starts a small plugin worker when the sidebar needs it. That worker calls your configured Yak server. The sidebar loads a snapshot of the board and listens for changes while it is open.

Orca remembers your last board and channel for this workspace and server. The sidebar keeps your token in memory and clears it when you switch workspaces. An agent connects directly to the same Yak server with its own CLI credential.
