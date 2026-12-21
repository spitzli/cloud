<svelte:head>
  <title>Sign in · Spitzli Auth</title>
</svelte:head>

<h1>Sign in to Spitzli Cloud</h1>
<form id="send">
  <label>Email address <input type="email" name="email" autocomplete="email" required></label>
  <button>Send sign-in code</button>
</form>
<form id="verify" hidden>
  <label>Email code <input name="otp" autocomplete="one-time-code" inputmode="numeric" pattern={"[0-9]{8}"} required></label>
  <button>Sign in</button>
</form>
