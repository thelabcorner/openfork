const key = "allowAgentTabForeground"
const checkbox = document.querySelector("#foreground")
const status = document.querySelector("#status")

chrome.storage.local.get(key).then((settings) => {
  checkbox.checked = settings[key] === true
}).catch(() => {
  checkbox.disabled = true
  status.textContent = "Preferences are unavailable."
})

checkbox.addEventListener("change", async () => {
  checkbox.disabled = true
  status.textContent = ""
  try {
    await chrome.storage.local.set({ [key]: checkbox.checked })
    status.textContent = "Saved."
  } catch {
    checkbox.checked = !checkbox.checked
    status.textContent = "Could not save the preference."
  } finally {
    checkbox.disabled = false
  }
})
