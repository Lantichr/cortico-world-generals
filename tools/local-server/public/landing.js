const input = document.getElementById('room-input');
const button = document.getElementById('enter-button');
const status = document.getElementById('landing-status');

function enter() {
  const room = input.value.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(room)) {
    status.textContent = '房间名使用字母、数字、下划线或连字符。';
    return;
  }
  location.href = `/games/${encodeURIComponent(room)}`;
}

button.addEventListener('click', enter);
input.addEventListener('keydown', (event) => { if (event.key === 'Enter') enter(); });
input.focus();
