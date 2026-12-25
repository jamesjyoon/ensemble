# Ensemble

An AI agent app that gets tasks done across Gmail, Google Calendar, Drive, Docs and Sheets, for work and personal errands.

- Live plan and a step-by-step trace of every app call
- Approval cards before anything is sent, booked, edited or deleted (three approval modes)
- Clarifying questions when a choice matters
- Editable memory
- Activity log with undo for reversible actions
- One-click routines
- **Choose the AI model that runs the agent**: free open models on your own computer (Ollama, LM Studio), hosted services (OpenRouter, Groq, Anthropic, OpenAI, Gemini, Mistral), or any OpenAI-compatible server. Switch at any time.

Ensemble runs in two ways, from the same `index.html`:

| | Inside Claude (artifact) | On your own computer (`server.js`) |
|---|---|---|
| Model | Claude, through your claude.ai plan | Any model you add under **Models and apps** |
| Apps | Your claude.ai connectors | Google, through your own Google sign-in |
| Data | Saved privately to your Claude account | Saved in your browser |
| Background schedules | Yes, through the Claude Code connector | Not yet |

## Run it on your own computer

You need [Node.js](https://nodejs.org) 18 or newer. Nothing else needs installing.

```bash
git clone https://github.com/jamesjyoon/ensemble.git
cd ensemble
cp .env.example .env
node server.js
```

Open http://localhost:8787 and go to **Models and apps**.

### Choose a model

Click **Add a model**, pick a service, then **Find models** to list what it offers. **Test** checks that the model answers and can call tools. You can add several models and switch between them from the menu under the task box. Each answer shows which model wrote it.

**Free, private, on your computer (recommended to start):**

1. Install [Ollama](https://ollama.com).
2. Pull a model that supports tool calling:
   ```bash
   ollama pull qwen3
   ```
3. Start Ensemble. If Ollama is running, Ensemble finds it and adds the model for you.

Larger models follow multi-step tasks much better. Something around 30B parameters, such as `qwen3:30b` or `gpt-oss:20b`, is a good target if your machine can run it. With small models (7–8B), keep **Small model** turned on in the model's settings: Ensemble then offers only the tools the task needs.

[LM Studio](https://lmstudio.ai) works the same way: load a model and start its local server.

**Hosted services:** paste an API key in the model's settings, or put it in `.env` (for example `OPENROUTER_API_KEY=...`) so it never touches the browser. Keys entered in the page are kept in that browser's local storage and sent only to your Ensemble server. OpenRouter models whose names end in `:free` cost nothing, but have tight rate limits. The services on hosted plans see the content of your tasks, including email text.

**Any other server** that speaks the OpenAI chat completions API with tool calls (vLLM, llama.cpp server, LocalAI…): choose **Other (OpenAI-compatible)** and enter its address.

### Connect Google

1. In the [Google Cloud console](https://console.cloud.google.com), create a project.
2. Enable the Gmail, Google Calendar, Google Drive, Google Docs and Google Sheets APIs.
3. Under **Google Auth Platform**, set up the consent screen as **External**, keep it in **Testing**, and add your own Google address as a test user.
4. Create an **OAuth client ID** of type **Web application** with this redirect URI:
   `http://localhost:8787/auth/google/callback`
5. Put the client ID and secret in `.env`, restart `node server.js`, and click **Connect Google** on the Models and apps page.

In testing mode Google allows up to 100 test users and asks you to sign in again about every 7 days. Publishing the app for other people needs Google's verification, because Gmail access is a restricted scope.

The Google sign-in is saved in `.data/google-token.json` on your computer. **Disconnect** deletes it and revokes it at Google.

## Security notes

- The server listens only on this computer (`127.0.0.1`) by default, rejects requests from other websites, and accepts only its own host names.
- To use it from other devices, set `HOST=0.0.0.0`, a long random `ACCESS_TOKEN`, and `BASE_URL` to the address you'll open (and add that `/auth/google/callback` URL to your Google OAuth client). Open the app once with `?t=YOUR_TOKEN`. Put it behind HTTPS if it leaves your home network.
- When it's reachable from other machines, model addresses you type in the page are refused unless you set `ALLOW_CUSTOM_LLM_URL=1`, so the server can't be used to reach your local network.
- Never commit `.env` or `.data/`. Both are in `.gitignore`.

## Files

- `index.html`: the whole app, for both modes.
- `server.js`: the standalone server: model relay, Google tools and sign-in, no dependencies.
- `.env.example`: settings for the server.
