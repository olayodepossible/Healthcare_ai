import json
import os
import smtplib
from email.message import EmailMessage
from pathlib import Path

from fastapi import FastAPI, Depends
from fastapi.responses import StreamingResponse, FileResponse
from fastapi.staticfiles import StaticFiles
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
from fastapi_clerk_auth import ClerkConfig, ClerkHTTPBearer, HTTPAuthorizationCredentials
from openai import OpenAI

app = FastAPI()

# Add CORS middleware (allows frontend to call backend)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Clerk authentication setup (strip env values — Docker/.env often inject stray newlines)
def _env_strip(key: str) -> str | None:
    v = os.getenv(key)
    return v.strip() if v else None


clerk_config = ClerkConfig(jwks_url=_env_strip("CLERK_JWKS_URL"))
clerk_guard = ClerkHTTPBearer(clerk_config)
API_KEY = _env_strip("OPENROUTER_API_KEY")
BASE_URL = _env_strip("OPEN_ROUTER_BASE_URL")
MODEL = "openai/gpt-4o-mini"

class Visit(BaseModel):
    patient_name: str
    patient_email: str
    date_of_visit: str
    notes: str
    logged_in_user: str

class SendEmailRequest(BaseModel):
    instruction: str
    patient_email: str


SEND_EMAIL_AGENT_SYSTEM = """You send follow-up emails to patients based on consultation output from the doctor's workflow.
The patient's email address is provided separately; you must not invent a different address.
Read the consultation output (especially any "Draft of email to patient" section) and call send_email_patient once with a clear subject line and a complete, patient-friendly body (plain text).
If the draft is missing or thin, synthesize an appropriate message from the summary and next steps."""


def send_email_patient_via_google_smtp(to_address: str, subject: str, body: str) -> dict:
    """Send a plain-text email via Gmail / Google Workspace SMTP (app password)."""
    gmail_user = _env_strip("GMAIL_USER")
    app_password = _env_strip("GMAIL_APP_PASSWORD")
    host = (_env_strip("GOOGLE_SMTP_HOST") or "smtp.gmail.com")
    port = int(_env_strip("GOOGLE_SMTP_PORT") or "587")

    if not gmail_user or not app_password:
        return {"ok": False, "error": "Gmail SMTP is not configured (GMAIL_USER / GMAIL_APP_PASSWORD)."}

    msg = EmailMessage()
    msg["Subject"] = subject
    msg["From"] = gmail_user
    msg["To"] = to_address
    msg.set_content(body)

    try:
        with smtplib.SMTP(host, port, timeout=30) as smtp:
            smtp.starttls()
            smtp.login(gmail_user, app_password)
            smtp.send_message(msg)
    except smtplib.SMTPException as e:
        return {"ok": False, "error": str(e)}
    except OSError as e:
        return {"ok": False, "error": str(e)}

    return {"ok": True, "to": to_address}


SEND_EMAIL_TOOLS = [
    {
        "type": "function",
        "function": {
            "name": "send_email_patient",
            "description": "Send the follow-up email to the patient. Call exactly once when the subject and body are ready.",
            "parameters": {
                "type": "object",
                "properties": {
                    "subject": {
                        "type": "string",
                        "description": "Email subject line, concise and appropriate for the patient.",
                    },
                    "body": {
                        "type": "string",
                        "description": "Full plain-text email body for the patient.",
                    },
                },
                "required": ["subject", "body"],
            },
        },
    },
]


def _assistant_message_for_history(msg) -> dict:
    """Serialize assistant message + tool_calls for the next chat completion request."""
    d: dict = {"role": msg.role}
    if msg.content is not None:
        d["content"] = msg.content
    if msg.tool_calls:
        d["tool_calls"] = [
            {
                "id": tc.id,
                "type": getattr(tc, "type", None) or "function",
                "function": {
                    "name": tc.function.name,
                    "arguments": tc.function.arguments,
                },
            }
            for tc in msg.tool_calls
        ]
    return d


def _execute_send_email(instruction: str, patient_email: str) -> dict:
    if not patient_email.strip():
        return {"ok": False, "error": "patient_email is required."}

    client = OpenAI(base_url=BASE_URL, api_key=API_KEY)
    messages = [
        {"role": "system", "content": SEND_EMAIL_AGENT_SYSTEM},
        {
            "role": "user",
            "content": (
                f"Recipient patient email (use this address only; it is set by the doctor in the app):\n"
                f"{patient_email.strip()}\n\n"
                f"Consultation output:\n{instruction}"
            ),
        },
    ]

    for _ in range(6):
        response = client.chat.completions.create(
            model=MODEL,
            messages=messages,
            tools=SEND_EMAIL_TOOLS,
            tool_choice="auto",
        )
        choice = response.choices[0]
        msg = choice.message
        messages.append(_assistant_message_for_history(msg))

        if not msg.tool_calls:
            return {
                "ok": False,
                "error": "Model did not call send_email_patient.",
                "assistant_message": msg.content or "",
            }

        tool_results = []
        sent = None
        for tc in msg.tool_calls:
            if tc.function.name != "send_email_patient":
                tool_results.append(
                    {
                        "role": "tool",
                        "tool_call_id": tc.id,
                        "content": json.dumps({"ok": False, "error": f"Unknown tool: {tc.function.name}"}),
                    }
                )
                continue
            try:
                args = json.loads(tc.function.arguments)
            except json.JSONDecodeError as e:
                tool_results.append(
                    {
                        "role": "tool",
                        "tool_call_id": tc.id,
                        "content": json.dumps({"ok": False, "error": f"Invalid JSON arguments: {e}"}),
                    }
                )
                continue
            subject = (args.get("subject") or "").strip()
            body = (args.get("body") or "").strip()
            if not subject or not body:
                tool_results.append(
                    {
                        "role": "tool",
                        "tool_call_id": tc.id,
                        "content": json.dumps({"ok": False, "error": "subject and body are required."}),
                    }
                )
                continue
            # Recipient always from the authenticated request, not the model.
            sent = send_email_patient_via_google_smtp(patient_email.strip(), subject, body)
            tool_results.append(
                {
                    "role": "tool",
                    "tool_call_id": tc.id,
                    "content": json.dumps(sent),
                }
            )

        messages.extend(tool_results)

        if sent and sent.get("ok"):
            return {"ok": True, "smtp": sent}

    return {"ok": False, "error": "Exceeded tool-call turns without a successful send."}

system_prompt = """
You are provided with notes written by a doctor from a patient's visit.
Your job is to summarize the visit for the doctor and provide an email.
Reply with exactly three sections with the headings:
### Summary of visit for the doctor's records
### Next steps for the doctor
### Draft of email to patient in patient-friendly language
"""

def user_prompt_for(visit: Visit) -> str:
    return f"""Create the summary, next steps and draft email for:
Patient Name: {visit.patient_name}
Date of Visit: {visit.date_of_visit}
Notes:
{visit.notes}
at the end of the email, include the following:
Best regards,
{visit.logged_in_user} (Dr.)
"""


@app.post("/api/consultation")
def consultation_summary(
    visit: Visit,
    creds: HTTPAuthorizationCredentials = Depends(clerk_guard),
):
    user_id = creds.decoded["sub"]
    client = OpenAI(
     base_url=BASE_URL,
    api_key=API_KEY,
)
    
    user_prompt = user_prompt_for(visit)
    prompt = [
        {"role": "system", "content": system_prompt},
        {"role": "user", "content": user_prompt},
    ]
    
    stream = client.chat.completions.create(
        model=MODEL,
        messages=prompt,
        stream=True,
    )
    
    def event_stream():
        for chunk in stream:
            text = chunk.choices[0].delta.content
            if text:
                lines = text.split("\n")
                for line in lines[:-1]:
                    yield f"data: {line}\n\n"
                    yield "data:  \n"
                yield f"data: {lines[-1]}\n\n"
    
    return StreamingResponse(event_stream(), media_type="text/event-stream")

@app.post("/api/send-email")
def send_email(
    request: SendEmailRequest,
    creds: HTTPAuthorizationCredentials = Depends(clerk_guard),
):
    _ = creds.decoded["sub"]
    result = _execute_send_email(request.instruction, request.patient_email)
    return {"result": result}

@app.get("/health")
def health_check():
    """Health check endpoint for AWS App Runner"""
    return {"status": "healthy"}

# Serve static files (our Next.js export) - MUST BE LAST!
static_path = Path("static")
if static_path.exists():
    # Serve index.html for the root path
    @app.get("/")
    async def serve_root():
        return FileResponse(static_path / "index.html")
    
    # Mount static files for all other routes
    app.mount("/", StaticFiles(directory="static", html=True), name="static")