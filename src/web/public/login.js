const error = /** @type {HTMLParagraphElement} */ (document.getElementById("login-error"));
const message = new URLSearchParams(location.search).get("error");

if (message !== null && message !== "") {
  error.textContent = message;
  error.hidden = false;
  history.replaceState(null, "", "/login");
}
