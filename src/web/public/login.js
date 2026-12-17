const form = /** @type {HTMLFormElement} */ (document.getElementById("login-form"));
const input = /** @type {HTMLInputElement} */ (document.getElementById("password"));
const error = /** @type {HTMLParagraphElement} */ (document.getElementById("login-error"));

form.addEventListener("submit", (event) => {
  event.preventDefault();
  error.hidden = true;
  void (async () => {
    const response = await fetch("/api/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: input.value }),
    });
    if (response.ok) {
      location.href = "/";
      return;
    }
    /** @type {unknown} */
    const body = await response.json().catch(() => ({}));
    error.textContent =
      typeof body === "object" && body !== null && "error" in body && typeof body.error === "string"
        ? body.error
        : "Sign in failed";
    error.hidden = false;
    input.select();
  })();
});
