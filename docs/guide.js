const form = document.querySelector("form");
const results = document.querySelector("#results");
const rows = results.querySelectorAll("tbody tr");

function showEntry() {
  const selected = new FormData(form);
  const original = selected.get("pin") === "0";
  const row = rows[2 * Number(selected.get("access")) + Number(selected.get("reader"))];
  const [reader, access, first, last] = Array.from(row.cells, cell => cell.textContent);
  const answer = original ? first : last;
  const denied = answer === "Denied";
  document.querySelector("#rev").textContent = original ? "Rev. 01" : "Rev. 02";
  document.querySelector("output strong").textContent = denied ? answer : answer + " herons";
  document.querySelector("output span").textContent = denied
    ? "Only Mira can read the notebook now. Jo’s old pin grants no access."
    : reader + " can read the " + (original ? "original entry" : "correction") +
      (access === "Shared" ? " while sharing is on." : " as the owner.");
}

showEntry();
form.addEventListener("change", showEntry);
form.hidden = document.querySelector(".page").hidden = false;
results.open = location.hash === "#results";
window.addEventListener("hashchange", () => {
  if (location.hash === "#results") results.open = true;
});

const copy = document.querySelector(".snippet button");
if (navigator.clipboard) {
  copy.hidden = false;
  copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(copy.closest(".snippet").querySelector("pre").textContent);
      copy.textContent = "Copied";
    } catch {
      copy.textContent = "Select and copy below";
    }
    setTimeout(() => { copy.textContent = "Copy commands"; }, 2500);
  });
}
