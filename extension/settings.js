const get = id => document.getElementById(id);
const button = document.querySelector('button');
chrome.storage.local.get({enabled:true,ai:false,custom:''}).then(config => {
  get('enabled').checked = config.enabled;
  get('ai').checked = config.ai;
  get('custom').value = config.custom;
  button.disabled = false;
});
button.onclick = async () => {
  await chrome.storage.local.set({enabled:get('enabled').checked, ai:get('ai').checked, custom:get('custom').value});
  document.querySelector('output').textContent = 'Saved';
};
document.oninput = () => document.querySelector('output').textContent = '';
