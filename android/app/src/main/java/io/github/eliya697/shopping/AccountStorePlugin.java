package io.github.eliya697.shopping;

import android.content.Context;
import android.content.SharedPreferences;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * A second, durable copy of the signed-in account (the JSON the page keeps in localStorage).
 * Android may clear a WebView's localStorage; SharedPreferences belong to the app itself and
 * are part of Android's app backup, so the account survives both.
 *
 * JS: AccountStore.get() -> { value? }, AccountStore.set({ value }), AccountStore.clear()
 */
@CapacitorPlugin(name = "AccountStore")
public class AccountStorePlugin extends Plugin {

    private static final String FILE = "account_store";
    private static final String KEY = "account";

    private SharedPreferences prefs() {
        return getContext().getSharedPreferences(FILE, Context.MODE_PRIVATE);
    }

    @PluginMethod
    public void get(PluginCall call) {
        JSObject ret = new JSObject();
        String value = prefs().getString(KEY, null);
        if (value != null) ret.put("value", value);
        call.resolve(ret);
    }

    @PluginMethod
    public void set(PluginCall call) {
        String value = call.getString("value");
        if (value == null || value.isEmpty() || value.length() > 20000) {
            call.reject("value is required");
            return;
        }
        prefs().edit().putString(KEY, value).commit();
        call.resolve();
    }

    @PluginMethod
    public void clear(PluginCall call) {
        prefs().edit().remove(KEY).commit();
        call.resolve();
    }
}
