package io.github.eliya697.shopping;

import android.os.CancellationSignal;
import androidx.core.content.ContextCompat;
import androidx.credentials.ClearCredentialStateRequest;
import androidx.credentials.Credential;
import androidx.credentials.CredentialManager;
import androidx.credentials.CredentialManagerCallback;
import androidx.credentials.CustomCredential;
import androidx.credentials.GetCredentialRequest;
import androidx.credentials.GetCredentialResponse;
import androidx.credentials.exceptions.ClearCredentialException;
import androidx.credentials.exceptions.GetCredentialCancellationException;
import androidx.credentials.exceptions.GetCredentialException;
import androidx.credentials.exceptions.NoCredentialException;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.google.android.libraries.identity.googleid.GetSignInWithGoogleOption;
import com.google.android.libraries.identity.googleid.GoogleIdTokenCredential;

/**
 * "Continue with Google" inside the app. Google blocks its web sign-in in WebViews, so the
 * page asks Android's Credential Manager instead: it shows the phone's Google accounts and
 * returns a signed Google ID token issued for the server's *web* client id (serverClientId).
 * The page sends that token to the server exactly like the web button's token.
 *
 * Needs an "Android" OAuth client in the same Google Cloud project, with this package name
 * and the SHA-1 of the key the APK is signed with (otherwise Google answers with an error).
 *
 * JS: GoogleSignIn.signIn({ serverClientId }) -> { idToken, email }
 *     errors: code "CANCELED" (closed by the user), "NO_CREDENTIAL", "FAILED"
 *     GoogleSignIn.signOut() -> forget the chosen account, so the next sign-in asks again
 */
@CapacitorPlugin(name = "GoogleSignIn")
public class GoogleSignInPlugin extends Plugin {

    @PluginMethod
    public void signIn(PluginCall call) {
        String clientId = call.getString("serverClientId", "");
        if (clientId == null || clientId.isEmpty()) {
            call.reject("serverClientId is required", "FAILED");
            return;
        }
        if (getActivity() == null) {
            call.reject("no activity", "FAILED");
            return;
        }
        GetSignInWithGoogleOption option = new GetSignInWithGoogleOption.Builder(clientId).build();
        GetCredentialRequest request = new GetCredentialRequest.Builder().addCredentialOption(option).build();
        CredentialManager manager = CredentialManager.create(getContext());

        manager.getCredentialAsync(
            getActivity(),
            request,
            new CancellationSignal(),
            ContextCompat.getMainExecutor(getContext()),
            new CredentialManagerCallback<GetCredentialResponse, GetCredentialException>() {
                @Override
                public void onResult(GetCredentialResponse result) {
                    Credential credential = result.getCredential();
                    if (credential instanceof CustomCredential
                        && GoogleIdTokenCredential.TYPE_GOOGLE_ID_TOKEN_CREDENTIAL.equals(credential.getType())) {
                        try {
                            GoogleIdTokenCredential google = GoogleIdTokenCredential.createFrom(credential.getData());
                            JSObject ret = new JSObject();
                            ret.put("idToken", google.getIdToken());
                            ret.put("email", google.getId());
                            call.resolve(ret);
                        } catch (Exception e) {
                            call.reject("could not read the Google credential", "FAILED", e);
                        }
                        return;
                    }
                    call.reject("unexpected credential type", "FAILED");
                }

                @Override
                public void onError(GetCredentialException e) {
                    String code = e instanceof GetCredentialCancellationException ? "CANCELED"
                        : e instanceof NoCredentialException ? "NO_CREDENTIAL"
                        : "FAILED";
                    String message = e.getMessage() != null ? e.getMessage() : e.getClass().getSimpleName();
                    call.reject(message, code);
                }
            }
        );
    }

    @PluginMethod
    public void signOut(PluginCall call) {
        CredentialManager.create(getContext()).clearCredentialStateAsync(
            new ClearCredentialStateRequest(),
            new CancellationSignal(),
            ContextCompat.getMainExecutor(getContext()),
            new CredentialManagerCallback<Void, ClearCredentialException>() {
                @Override
                public void onResult(Void result) {
                    call.resolve();
                }

                @Override
                public void onError(ClearCredentialException e) {
                    call.resolve(); // nothing to clear is fine
                }
            }
        );
    }
}
